const fs = require('fs')
const p = require('path')

const {
  SupportedTypes,
  BitwiseNumericTypes,
  getBitwiseSize,
  getDefaultValue,
  getOptimizedEncoder
} = require('./lib/types.js')

const generateCode = require('./lib/codegen')

const JSON_FILE_NAME = 'schema.json'
const CODE_FILE_NAME = 'index.js'

class ResolvedType {
  constructor(hyperschema, fqn, description, existing) {
    this.hyperschema = hyperschema
    this.description = description
    this.name = description?.name || fqn
    this.namespace = description?.namespace || ''
    this.derived = description.derived
    this.existing = existing
    this.fqn = fqn

    this.isPrimitive = false
    this.isEnum = false
    this.isStruct = false
    this.isArray = false
    this.isRecord = false
    this.isAlias = false
    this.isExternal = false
    this.isVersioned = false

    this.version = -1
  }

  link() {}

  postlink() {}

  frameable() {
    return false
  }

  toJSON() {
    return {
      name: this.name,
      namespace: this.namespace
    }
  }
}

class Primitive extends ResolvedType {
  constructor(name) {
    super(null, name, name, null)
    this.isPrimitive = true
    this.bool = this.name === 'bool'
    this.bitwise = getBitwiseSize(this.name)
    this.default = getDefaultValue(this.name)
  }

  static AllPrimitives = new Map(
    [...SupportedTypes].map((name) => {
      return [name, new this(name)]
    })
  )
}

class Alias extends ResolvedType {
  constructor(hyperschema, fqn, description, existing) {
    super(hyperschema, fqn, description, existing)
    this.isAlias = true

    this.type = hyperschema.resolve(description.alias)
    if (!this.type)
      throw new Error(`Cannot resolve alias target ${description.alias} in ${description.name}`)

    this.default = this.type.default

    if (existing) {
      if (existing.type.name !== this.type.name) {
        throw new Error(`Remapping an alias: ${fqn}`)
      }
      this.version = existing.version
    } else if (!this.derived) {
      this.hyperschema.maybeBumpVersion()
      this.version = this.hyperschema.initializing
        ? this.description.version
        : this.hyperschema.version
    }
  }

  frameable() {
    return this.type.frameable()
  }

  toJSON() {
    return {
      name: this.name,
      namespace: this.namespace,
      alias: this.type.fqn,
      version: this.version
    }
  }
}

class ExternalType extends ResolvedType {
  constructor(hyperschema, fqn, description, existing) {
    super(hyperschema, fqn, description, existing)

    this.isExternal = true
    this.default = null
    this.filename = hyperschema.namespaces.get(description.namespace)?.external || null
    this.external = description.external
  }

  require(filename) {
    return p.relative(p.join(filename, '..'), p.resolve(this.filename)).replaceAll('\\', '/')
  }

  toJSON() {
    return {
      name: this.description.name,
      namespace: this.namespace,
      external: this.description.external
    }
  }
}

class Enum extends ResolvedType {
  constructor(hyperschema, fqn, description, existing) {
    super(hyperschema, fqn, description, existing)

    this.isEnum = true
    this.enum = []
    this.offset = typeof description.offset === 'number' ? description.offset : 1
    this.default = description.strings ? null : 0
    this.strings = !!description.strings
    this.strict = !!description.strict

    if (this.existing) {
      if (!this.existing.enum) {
        throw new Error('Previous declaration was not an enum')
      }

      if (this.existing.enum.length > description.enum.length) {
        throw new Error('An enum value was removed')
      }
    }

    for (let i = 0; i < description.enum.length; i++) {
      const d = description.enum[i]
      const key = typeof d === 'string' ? d : d.key
      const prev = i < this.existing?.enum.length ? this.existing.enum[i] : null

      if (prev && prev.key !== key) {
        throw new Error(`Enum ${i} in ${fqn} changed. Was "${prev.key}" but is now "${key}`)
      }

      if (!prev) {
        hyperschema.maybeBumpVersion()
      }

      this.enum.push({
        key,
        version: hyperschema.initializing ? d.version : prev ? prev.version : hyperschema.version
      })
    }
  }

  toJSON() {
    const json = {
      name: this.description.name,
      namespace: this.namespace,
      offset: this.offset,
      enum: this.enum,
      strings: this.strings
    }

    if (this.strict) json.strict = true

    return json
  }
}

class StructField {
  constructor(hyperschema, struct, position, flag, description) {
    this.hyperschema = hyperschema
    this.description = description
    this.name = this.description.name
    this.required = this.description.required
    this.external = this.description.external
    this.inline = this.description.inline
    this.useDefault = this.description.useDefault !== false

    // a constant field is never encoded, decode always yields the literal
    this.isConstant = this.description.constant !== undefined
    this.constant = this.isConstant ? this.description.constant : undefined

    this.position = position
    this.struct = struct
    this.flag = flag

    if (this.isConstant) {
      const tag = `${this.struct.fqn}/${this.name}`
      if (!isConstantValue(this.constant)) {
        throw new Error(`Constant must be a bool, integer, string or null: ${tag}`)
      }
      if (this.required || this.description.array || this.inline || this.description.record) {
        throw new Error(`Constant cannot be required, array, inline or record: ${tag}`)
      }
    }

    this.type = hyperschema.resolve(description.type) || null
    this.typeFqn = this.type ? this.type.fqn : description.type

    this.array = !!this.description.array
    this.record = !!this.description.record

    if (this.record) {
      throw new Error(`Record not supported as field. Use @example/my-record`)
    }

    this.version = description.version || hyperschema.version

    if (this.struct.existing) {
      const tag = `${this.struct.fqn}/${this.description.name}`
      const prevField = this.struct.existing.fields[position]

      if (prevField) {
        if (prevField.typeFqn !== this.typeFqn) {
          throw new Error(`Field was modified: ${tag}`)
        } else if (prevField.required !== this.required) {
          throw new Error(`A required field must always stay required: ${tag}`)
        } else if (prevField.isConstant !== this.isConstant) {
          throw new Error(`A constant field must always stay constant: ${tag}`)
        }
        this.version = prevField.version
      } else if (!this.struct.derived && !this.isConstant) {
        // constants are not on the wire, adding one is not a version bump
        hyperschema.maybeBumpVersion()
        this.version = hyperschema.version
      }
    }
  }

  getDefaultValue() {
    return !this.useDefault ? undefined : this.array ? null : this.type.default
  }

  link() {
    if (this.type === null) this.type = this.hyperschema.resolve(this.description.type) || null
    if (this.type === null) {
      throw new Error(`Cannot resolve field type ${this.description.type} in ${this.name}`)
    }
    this.optimizedEncoder = getOptimizedEncoder(this)
  }

  get framed() {
    return this.type.frameable()
  }

  toJSON() {
    return {
      name: this.description.name,
      required: this.description.required,
      array: this.description.array,
      record: this.description.record,
      inline: this.description.inline,
      constant: this.constant,
      type: this.typeFqn,
      version: this.version
    }
  }
}

function isConstantValue(value) {
  if (value === null) return true
  const t = typeof value
  return t === 'boolean' || t === 'string' || (t === 'number' && Number.isInteger(value))
}

class Array extends ResolvedType {
  constructor(hyperschema, fqn, description, existing) {
    super(hyperschema, fqn, description, existing)
    this.isArray = true
    this.default = null

    if (!description.type) {
      throw new Error(`Array ${this.fqn}: required 'type' definition is missing`)
    }

    this.type = hyperschema.resolve(description.type)
    this.framed = this.type.frameable()
    this.optimizedEncoder = getOptimizedEncoder(this)

    // a bitwise uint has no standalone encoding, it only exists inside a struct's flags
    if (BitwiseNumericTypes.has(description.type)) {
      throw new Error(`Array ${this.fqn}: ${description.type} cannot be used as an array`)
    }

    if (!description.name) {
      throw new Error(`Array ${this.fqn}: required 'name' definition is missing`)
    }

    if (!description.namespace) {
      throw new Error(`Array ${this.fqn}: required 'namespace' definition is missing`)
    }

    if (this.existing) {
      if (this.existing.type.fqn !== this.type.fqn) {
        throw new Error(`Array was modified: ${this.fqn}`)
      }
    }
  }

  toJSON() {
    return {
      name: this.name,
      namespace: this.namespace,
      array: true,
      type: this.type.fqn
    }
  }
}

class Record extends ResolvedType {
  constructor(hyperschema, fqn, description, existing) {
    super(hyperschema, fqn, description, existing)
    this.isRecord = true
    this.default = null

    if (!description.key) {
      throw new Error(`Record ${this.fqn}: required 'key' definition is missing`)
    }

    if (!description.value) {
      throw new Error(`Record ${this.fqn}: required 'value' definition is missing`)
    }

    this.key = hyperschema.resolve(description.key)
    this.value = hyperschema.resolve(description.value)

    if (!description.name) {
      throw new Error(`Record ${this.fqn}: required 'name' definition is missing`)
    }

    if (!description.namespace) {
      throw new Error(`Record ${this.fqn}: required 'namespace' definition is missing`)
    }

    if (this.existing) {
      if (this.existing.key.fqn !== this.key.fqn || this.existing.value.fqn !== this.value.fqn) {
        throw new Error(`Record was modified: ${this.fqn}`)
      }
    }
  }

  toJSON() {
    return {
      name: this.name,
      namespace: this.namespace,
      record: true,
      key: this.key.fqn,
      value: this.value.fqn
    }
  }
}

class VersionedType extends ResolvedType {
  constructor(hyperschema, fqn, description, existing) {
    super(hyperschema, fqn, description, existing)
    this.isVersioned = true
    this.default = null
    this.filename = hyperschema.namespaces.get(description.namespace)?.external || null

    if (!description.versions) {
      throw new Error(`VersionedType ${this.fqn}: required 'versions' definition is missing`)
    }

    this.versions = description.versions.map((v) => {
      return {
        typeName: v.type,
        get type() {
          return hyperschema.resolve(this.typeName)
        },
        version: v.version,
        map: v.map || null
      }
    })

    // a schema.json written before framing existed has no flag: keep its layout
    this.framed = description.framed ?? existing?.framed ?? !hyperschema.initializing

    if (!description.name) {
      throw new Error(`VersionedType ${this.fqn}: required 'name' definition is missing`)
    }

    if (!description.namespace) {
      throw new Error(`VersionedType ${this.fqn}: required 'namespace' definition is missing`)
    }

    if (this.existing) {
      if (this.existing.fqn !== fqn) {
        throw new Error(`VersionedType was modified: ${this.fqn}`)
      }
    }
  }

  link() {
    for (const v of this.versions) {
      if (!v.type) {
        throw new Error(`VersionedType ${this.fqn}: cannot resolve version type ${v.typeName}`)
      }
      v.type.expectsVersion = true
    }
  }

  require(filename) {
    return p.relative(p.join(filename, '..'), p.resolve(this.filename)).replaceAll('\\', '/')
  }

  toJSON() {
    return {
      name: this.name,
      namespace: this.namespace,
      framed: this.framed,
      versions: this.versions.map((version) => ({
        type: version.typeName,
        map: version.map,
        version: version.version
      }))
    }
  }
}

class Struct extends ResolvedType {
  constructor(hyperschema, fqn, description, existing) {
    super(hyperschema, fqn, description, existing)
    this.isStruct = true
    this.isInlined = false

    this.default = null
    this.expectsVersion = false

    this.fields = []
    this.fieldsByName = new Map()
    this.resolvedFields = []

    this.optionals = []
    this.maxFlag = 0
    this.flagsPosition = -1

    this.linked = false

    this.compact = !!description.compact

    if (Number.isInteger(description.flagsPosition)) {
      this.flagsPosition = description.flagsPosition
    }

    if (!description.name) {
      throw new Error(`Struct ${this.fqn}: required 'name' definition is missing`)
    }

    if (!description.fields) {
      throw new Error(`Struct ${this.fqn}: required 'fields' definition is missing`)
    }

    if (this.existing) {
      const oldLength = this.existing.fields.filter((f) => !f.isConstant).length
      const newLength = this.description.fields.filter((f) => f.constant === undefined).length
      if (oldLength > newLength) {
        throw new Error(`A field was removed: ${this.fqn}`)
      } else if (this.compact && oldLength !== newLength) {
        throw new Error(`A compact struct was expanded: ${this.fqn}`)
      }
    } else if (!this.derived) {
      this.hyperschema.maybeBumpVersion()
      this.version = this.hyperschema.initializing
        ? this.description.version
        : this.hyperschema.version
    }

    let indexBeforeOptional = -1
    for (let i = 0; i < description.fields.length; i++) {
      const fieldDescription = description.fields[i]

      // a bitwise uint has no standalone encoding, it only exists inside the flags
      if (fieldDescription.array && BitwiseNumericTypes.has(fieldDescription.type)) {
        throw new Error(
          `Struct ${this.fqn}: ${fieldDescription.type} cannot be used as an array (${fieldDescription.name})`
        )
      }

      // bools or bitwise uints can only be set in the flag, so auto downgrade the from required
      // TODO: if we add semantic meaning to required, ie "user MUST set this", we should
      // add an additional state for this
      // arrays are exempt: they carry a value of their own and never live in the flag
      if (fieldDescription.required && !fieldDescription.array) {
        if (fieldDescription.type === 'bool' || BitwiseNumericTypes.has(fieldDescription.type)) {
          fieldDescription.required = false
        }
      }
      const constant = fieldDescription.constant !== undefined
      const optional = !fieldDescription.required && !constant
      const flag = optional ? (this.maxFlag === 0 ? 1 : this.maxFlag * 2) : 0
      const field = new StructField(hyperschema, this, i, flag, fieldDescription)

      if (fieldDescription.inline) {
        if (fieldDescription.record) {
          throw new Error(`Struct ${this.fqn}: Records cannot be inlined`)
        }
        if (!field.type.compact) throw new Error(`Struct ${this.fqn}: inline requires compact`)
        if (fieldDescription.array) {
          throw new Error(`Struct ${this.fqn}: Arrays cannot be inlined`)
        }
      }

      this.fields.push(field)
      this.fieldsByName.set(field.name, field)

      if (optional) {
        this.optionals.push(field)
        this.maxFlag = flag
      }
      if (indexBeforeOptional === -1 && (optional || fieldDescription.inline)) {
        indexBeforeOptional = i
        if (this.flagsPosition === -1) {
          this.flagsPosition = i
        }
      }
    }

    if (this.flagsPosition > indexBeforeOptional) {
      throw new Error(
        `Struct ${this.fqn}: flagsPosition (${this.flagsPosition}) must be before optional fields (max ${indexBeforeOptional})`
      )
    }
  }

  _resolveField(field, flag, shift) {
    const bitwise = field.isConstant ? 0 : getBitwiseSize(field.type.fqn)
    const entry = {
      bits: bitwise ? bitwise - 1 : 0, // -1 cause its optional always
      field,
      flag,
      shift,
      fields: []
    }

    if (!field.type.isStruct || !field.inline || field.isConstant) {
      return entry
    }

    const bits = entry.bits
    for (const f of field.type.fields) {
      if (!f.required && !f.isConstant) {
        entry.bits++
        flag = nextFlag(flag, 1)
      }

      const next = this._resolveField(f, flag, entry.bits - bits)

      entry.bits += next.bits
      entry.fields.push(next)

      flag = nextFlag(flag, next.bits)
    }

    return entry
  }

  link() {
    for (const f of this.fields) f.link()
  }

  postlink() {
    if (this.linked) return
    this.linked = true

    let bits = 0
    let maxIncrease = 1
    let flag = 0

    for (const f of this.fields) {
      f.flag *= maxIncrease
      if (f.inline && f.type.isStruct) f.type.isInlined = true

      if (!f.required && !f.isConstant) {
        flag = nextFlag(flag, 1)
        bits++
      }
      const next = this._resolveField(f, flag, bits)
      bits += next.bits
      flag = nextFlag(flag, next.bits)
      this.resolvedFields.push(next)

      if (next.bits) maxIncrease *= 2 ** next.bits
    }

    this.maxFlag *= maxIncrease
  }

  frameable() {
    return !this.compact
  }

  toJSON() {
    return {
      name: this.name,
      namespace: this.namespace,
      compact: this.compact,
      flagsPosition: this.flagsPosition,
      fields: this.fields.map((f) => f.toJSON())
    }
  }
}

class HyperschemaNamespace {
  constructor(hyperschema, name) {
    this.hyperschema = hyperschema
    this.name = name
    this.external = null
    this.fromJSON = false
  }

  require(filename) {
    this.external = filename
  }

  register(description) {
    return this.hyperschema.register({
      ...description,
      namespace: this.name
    })
  }
}

module.exports = class Hyperschema {
  constructor(json, { dir = null, versioned = true } = {}) {
    this.version = json ? json.version : versioned ? 0 : 1
    this.versioned = versioned
    this.schema = []
    this.dir = dir

    this.namespaces = new Map()
    this.positionsByType = new Map()
    this.typesByPosition = new Map()
    this.types = new Map()

    this.changed = false
    this.initializing = true

    if (json) {
      if (json.namespaces) {
        for (const desc of json.namespaces) {
          const ns = this.namespace(desc.name)
          if (desc.external) {
            ns.require(this.dir ? p.resolve(this.dir, desc.external) : desc.external)
          }
          ns.fromJSON = true
        }
      }
      for (let i = 0; i < json.schema.length; i++) {
        const description = json.schema[i]
        this.register(description)
      }
    }
    this.initializing = false
    this.linkAll() // link all existing ones
  }

  static esm = false

  _getFullyQualifiedName(description) {
    if (description.namespace === null) return description.name
    return '@' + description.namespace + '/' + description.name
  }

  maybeBumpVersion() {
    if (this.changed || this.initializing) return
    this.changed = true
    if (this.versioned) this.version += 1
  }

  linkAll() {
    for (const t of this.types.values()) t.link()
    for (const t of this.types.values()) t.postlink()
  }

  register(description) {
    const fqn = this._getFullyQualifiedName(description)
    const existing = this.types.get(fqn)
    const existingPosition = this.positionsByType.get(fqn)

    let type = null
    if (description.alias) {
      type = new Alias(this, fqn, description, existing)
    } else if (description.enum) {
      type = new Enum(this, fqn, description, existing)
    } else if (description.array) {
      type = new Array(this, fqn, description, existing)
    } else if (description.record) {
      type = new Record(this, fqn, description, existing)
    } else if (description.external) {
      type = new ExternalType(this, fqn, description, existing)
    } else if (description.versions) {
      type = new VersionedType(this, fqn, description, existing)
    } else {
      type = new Struct(this, fqn, description, existing)
    }
    this.types.set(fqn, type)

    const json = type.toJSON()
    if (existing) {
      this.schema[existingPosition] = json
    } else {
      const position = this.schema.push(json) - 1
      this.positionsByType.set(fqn, position)
      this.typesByPosition.set(position, fqn)
    }

    return type
  }

  namespace(name) {
    const existing = this.namespaces.get(name)
    if (existing) {
      if (!existing.fromJSON) throw new Error('Namespace already exists')
      existing.fromJSON = false
      return existing
    }
    const ns = new HyperschemaNamespace(this, name)
    this.namespaces.set(name, ns)
    return ns
  }

  resolve(fqn, { aliases = true } = {}) {
    if (Primitive.AllPrimitives.has(fqn)) return Primitive.AllPrimitives.get(fqn)
    const type = this.types.get(fqn)
    if (!aliases && type.isAlias) return type.type
    return type
  }

  toJSON({ dir = this.dir } = {}) {
    this.linkAll()

    const json = {
      version: this.version,
      schema: this.schema.filter((t) => !t.derived)
    }
    const namespaces = []
    for (const ns of this.namespaces.values()) {
      if (!ns.external) continue
      const external = p.resolve(ns.external)
      namespaces.push({
        name: ns.name,
        external: dir ? p.relative(p.resolve(dir), external).replaceAll('\\', '/') : external
      })
    }
    if (namespaces.length > 0) json.namespaces = namespaces
    return json
  }

  toCode({ esm = this.constructor.esm, filename } = {}) {
    this.linkAll()

    return generateCode(this, { esm, filename })
  }

  static toDisk(hyperschema, dir, opts) {
    if (typeof dir === 'object' && dir) {
      opts = dir
      dir = null
    }

    hyperschema.linkAll()

    if (!dir) dir = hyperschema.dir
    fs.mkdirSync(dir, { recursive: true })

    const jsonPath = p.join(p.resolve(dir), JSON_FILE_NAME)
    const codePath = p.join(p.resolve(dir), CODE_FILE_NAME)

    fs.writeFileSync(jsonPath, JSON.stringify(hyperschema.toJSON({ dir }), null, 2) + '\n', {
      encoding: 'utf-8'
    })
    fs.writeFileSync(codePath, hyperschema.toCode({ ...opts, filename: codePath }), {
      encoding: 'utf-8'
    })
  }

  static from(json, opts) {
    if (typeof json === 'string') {
      const jsonFilePath = p.join(p.resolve(json), JSON_FILE_NAME)
      let exists = false
      try {
        fs.statSync(jsonFilePath)
        exists = true
      } catch (err) {
        if (err.code !== 'ENOENT') throw err
      }
      if (exists)
        return new this(JSON.parse(fs.readFileSync(jsonFilePath)), {
          ...opts,
          dir: json
        })
      return new this(null, { ...opts, dir: json })
    }
    return new this(json, opts)
  }
}

function nextFlag(f, n) {
  if (n === 0) return f
  if (f === 0) {
    f = 1
    n--
  }
  return f * 2 ** n
}

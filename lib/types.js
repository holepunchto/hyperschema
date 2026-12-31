const BitwiseNumericTypes = new Set(['uint1', 'uint2', 'uint3', 'uint4', 'uint5', 'uint6', 'uint7'])
const NumericTypes = new Set([
  'uint',
  ...BitwiseNumericTypes,
  'uint8',
  'uint16',
  'uint24',
  'uint32',
  'uint40',
  'uint48',
  'uint56',
  'uint64',
  'int',
  'int8',
  'int16',
  'int24',
  'int32',
  'int40',
  'int48',
  'int56',
  'int64',
  'float32',
  'float64',
  'port',
  'lexint'
])
const StringTypes = new Set(['string', 'utf8', 'ascii', 'hex'])
const BigIntTypes = new Set(['bigint', 'biguint64', 'bigint64'])
const ObjectTypes = new Set([
  'fixed8',
  'fixed16',
  'fixed24',
  'fixed32',
  'fixed48',
  'fixed64',
  'buffer',
  'optionalBuffer',
  'date'
])
const BooleanTypes = new Set(['bool'])
const NetworkTypes = new Set(['ip', 'ipv4', 'ipv6', 'ipAddress', 'ipv4Address', 'ipv6Address'])
const SupportedTypes = new Set([
  ...NumericTypes,
  ...StringTypes,
  ...BigIntTypes,
  ...ObjectTypes,
  ...BooleanTypes,
  ...NetworkTypes,
  'none',
  'raw',
  'json'
])

function getBitwiseSize(type) {
  if (type === 'uint1') return 1
  if (type === 'uint2') return 2
  if (type === 'uint3') return 3
  if (type === 'uint4') return 4
  if (type === 'uint5') return 5
  if (type === 'uint6') return 6
  if (type === 'uint7') return 7
  return 0
}

function getDefaultValue(type) {
  if (NumericTypes.has(type)) return 0
  if (BigIntTypes.has(type)) return 0n
  if (BooleanTypes.has(type)) return false
  return null
}

function isBoolType(type) {
  if (type.isAlias) return isBoolType(type.type)
  return !!type.bool
}

// Defines rules (aka match(type, ctx)) and an equivalent encoder (for input &
// output) but thats optimized otherwise, uses less bytes, faster etc.
// For example, hyperschema would generate c.array(c.bool) for a struct field
// that's an array of bools. But c.bitarray could be used instead since the
// array must be homogeneous and bools can be encoded efficiently as bits.
// ctx describes how the type is being used: { array, record, framed }.
// Add future equivalences here instead of special-casing them in codegen.
const OptimizedEncoders = [
  {
    match: (type, ctx) => ctx.array && !ctx.record && !ctx.framed && isBoolType(type),
    encoder: 'c.bitarray'
  }
]

// node is a StructField or an array-type struct - anything exposing .type
// plus the .array/.isArray, .record and .framed flags that describe its usage
function getOptimizedEncoder(node) {
  const ctx = {
    array: !!(node.array || node.isArray),
    record: !!node.record,
    framed: !!node.framed
  }
  for (const { match, encoder } of OptimizedEncoders) {
    if (match(node.type, ctx)) return encoder
  }
  return null
}

module.exports = {
  SupportedTypes,
  BitwiseNumericTypes,
  getDefaultValue,
  getBitwiseSize,
  getOptimizedEncoder
}

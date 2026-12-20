globalThis.evaluate = function (inputJson) {
  var input = JSON.parse(inputJson)
  var points = input.facts.filter(function (fact) {
    var quantity = fact.value.normalizedValue
    return fact.category === 'laboratory' && fact.presence === 'present'
      && fact.itemCode.code === '13457-7' && fact.effectiveAt !== null
      && quantity !== null && typeof quantity === 'object'
      && quantity.unit === 'mmol/L' && typeof quantity.value === 'number'
      && quantity.value > 0 && Number.isFinite(quantity.value)
  })
  points.sort(function (a, b) {
    if (a.effectiveAt !== b.effectiveAt) return a.effectiveAt < b.effectiveAt ? -1 : 1
    return a.factId < b.factId ? -1 : a.factId > b.factId ? 1 : 0
  })
  if (points.length < 2 || points[0].effectiveAt === points[points.length - 1].effectiveAt) {
    return JSON.stringify({ kind: 'unavailable', reason: 'insufficient-input' })
  }
  function measurement(fact) {
    return { factId: fact.factId, measuredAt: fact.effectiveAt, value: fact.value.normalizedValue.value }
  }
  var baseline = measurement(points[0])
  var latest = measurement(points[points.length - 1])
  return JSON.stringify({
    kind: 'comparison', itemCode: '13457-7', unit: 'mmol/L',
    baseline: baseline, latest: latest, delta: Number((latest.value - baseline.value).toFixed(6)),
  })
}

// Submitted totals have at most one decimal. Summing integer tenths avoids
// SQL/JavaScript floating-point accumulation differences in backup validation.
export const AGGREGATION_VERSION='integer-tenths-v1'
export function averageFromTenths(sum,count) {
  return count>0 ? Math.round(Number(sum)/Number(count))/10 : null
}
export function averageScore(values) {
  return averageFromTenths(values.reduce((sum,value)=>sum+Math.round(value*10),0),values.length)
}

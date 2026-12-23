export function toVersion3(old) {
  return { ...JSON.parse(JSON.stringify(old).replaceAll("folder", "notebook")), version: 3 };
}

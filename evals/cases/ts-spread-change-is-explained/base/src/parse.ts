export interface Row {
  name: string;
  city: string;
}

export function parseRow(line: string): Row {
  const [name = "", city = ""] = line.split(",");
  return { name: name.trim(), city: city.trim() };
}

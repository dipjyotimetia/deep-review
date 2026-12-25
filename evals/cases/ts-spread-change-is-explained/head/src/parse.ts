export interface Row {
  name: string;
  city: string;
  tags: string[];
}

export function parseTags(text: string): string[] {
  const tags: string[] = [];
  for (const part of text.split(";")) {
    const tag = part.trim().toLowerCase();
    if (tag !== "" && !tags.includes(tag)) tags.push(tag);
  }
  return tags;
}

export function parseRow(line: string): Row {
  const [name = "", city = "", tags = ""] = line.split(",");
  return { name: name.trim(), city: city.trim(), tags: parseTags(tags) };
}

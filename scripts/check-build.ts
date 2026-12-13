import fs from "node:fs";
import path from "node:path";

const comment = /<!--[\s\S]*?-->/g;
const script =
  /<script\b((?:"[^"]*"|'[^']*'|[^'">])*)>([\s\S]*?)<\/script\s*>/gi;
const styleElement = /<style\b/gi;
const startTag = /<[a-z][^\s/>]*((?:"[^"]*"|'[^']*'|[^'">])*)>/gi;
const attributeValue = /"[^"]*"|'[^']*'/g;
const dataUri = /data:[a-z]+\/[a-z0-9][a-z0-9!#$&^_.+-]*\s*[;,]/gi;

function excerpt(text: string): string {
  return text.slice(0, 40);
}

// Attribute values are dropped so that text inside them, such as
// content="... onload=...", is not taken for an attribute.
function attributeNames(attributes: string): string {
  return attributes.replace(attributeValue, '""');
}

function checkHtml(file: string, problems: string[]): void {
  const html = fs.readFileSync(file, "utf8").replace(comment, "");

  for (const [tag, attributes, content] of html.matchAll(script)) {
    const names = attributeNames(attributes);
    if (!/[\s/]src\s*=/i.test(names) || content.trim() !== "") {
      problems.push(`${file}: inline script: ${excerpt(tag)}`);
    }
  }
  for (const [tag] of html.matchAll(styleElement)) {
    problems.push(`${file}: style element: ${excerpt(tag)}`);
  }
  for (const [tag, attributes] of html.matchAll(startTag)) {
    const names = attributeNames(attributes);
    if (/[\s/]style\s*=/i.test(names)) {
      problems.push(`${file}: style attribute: ${excerpt(tag)}`);
    }
    if (/[\s/]on[a-z]+\s*=/i.test(names)) {
      problems.push(`${file}: event handler attribute: ${excerpt(tag)}`);
    }
  }
}

function filesUnder(directory: string): string[] {
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  return entries.flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    return entry.isDirectory() ? filesUnder(entryPath) : [entryPath];
  });
}

// Files are read as latin1 whatever their type, so binary files are
// checked too and never fail to decode.
function checkAsset(file: string, problems: string[]): void {
  const text = fs.readFileSync(file, "latin1");
  for (const [uri] of text.matchAll(dataUri)) {
    problems.push(`${file}: data: URI: ${excerpt(uri)}`);
  }
}

const directory = process.argv[2] ?? "dist";
const index = path.join(directory, "index.html");
const assets = path.join(directory, "assets");
const problems: string[] = [];

if (fs.existsSync(index)) {
  checkHtml(index, problems);
} else {
  problems.push(`${index}: not found`);
}
if (fs.existsSync(assets)) {
  for (const file of filesUnder(assets)) {
    checkAsset(file, problems);
  }
}

for (const problem of problems) {
  console.error(problem);
}
if (problems.length > 0) {
  process.exitCode = 1;
}

import { parse } from "parse5";
function relative(reference) {
  return reference.length > 0 && !/^(?:[a-z][a-z\d+.-]*:|[/#?])/iu.test(reference) && !reference.includes("\0");
}
const attribute = (element, name) => element.attrs.find((attr) => attr.name === name)?.value;
const attributeRange = (element, name) => {
  const location = element.sourceCodeLocation?.attrs?.[name];
  return location === void 0 ? void 0 : { start: location.startOffset, end: location.endOffset };
};
function scanCanvasSource(html) {
  const doc = parse(html, { sourceCodeLocationInfo: true });
  const assets = [];
  const byKey = /* @__PURE__ */ new Map();
  let hasBaseHref = false;
  const collect = (element, kind) => {
    const name = kind === "script" ? "src" : "href";
    const reference = attribute(element, name);
    if (reference === void 0) return;
    const suffix = reference.search(/[?#]/u);
    const path = suffix === -1 ? reference : reference.slice(0, suffix);
    if (!relative(reference) || !(kind === "script" ? /\.js$/iu : /\.css$/iu).test(path)) return;
    const key = `${kind}:${reference}`;
    const entry = byKey.get(key);
    const range = attributeRange(element, name);
    if (entry !== void 0) {
      if (range !== void 0) entry.ranges.push(range);
      return;
    }
    const asset = { kind, reference, ranges: range === void 0 ? [] : [range] };
    byKey.set(key, asset);
    assets.push(asset);
  };
  const visit = (node) => {
    for (const child of node.childNodes) {
      const element = child;
      if (element.tagName === void 0) continue;
      if (element.tagName === "base" && attribute(element, "href") !== void 0) hasBaseHref = true;
      if (element.tagName === "script") {
        const type = attribute(element, "type")?.trim().toLowerCase() ?? "";
        if (["", "text/javascript", "application/javascript"].includes(type)) collect(element, "script");
      } else if (element.tagName === "link") {
        const rel = attribute(element, "rel") ?? "";
        if (rel.toLowerCase().split(/\s+/u).includes("stylesheet")) collect(element, "stylesheet");
      }
      visit(element);
    }
  };
  visit(doc);
  return { hasBaseHref, assets };
}
function captureInsertion(html) {
  const doc = parse(html, { sourceCodeLocationInfo: true });
  const root = doc.childNodes.find((child) => child.tagName === "html");
  const head = root?.childNodes.find((child) => child.tagName === "head");
  const headTag = head?.sourceCodeLocation?.startTag;
  if (headTag !== void 0) return { offset: headTag.endOffset, wrapHead: false };
  const rootTag = root?.sourceCodeLocation?.startTag;
  if (rootTag !== void 0) return { offset: rootTag.endOffset, wrapHead: true };
  const doctype = doc.childNodes.find((child) => child.nodeName === "#documentType");
  const doctypeEnd = doctype?.sourceCodeLocation?.endOffset;
  if (doctypeEnd !== void 0) return { offset: doctypeEnd, wrapHead: false };
  return { offset: 0, wrapHead: false };
}
export {
  captureInsertion,
  scanCanvasSource
};

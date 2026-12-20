import { parser } from "sax";

const namespace = "http://www.portalfiscal.inf.br/nfe";
const layoutVersion = "4.00";
export const MAX_NFE_XML_BYTES = 512 * 1024;
const maxDepth = 24;
const maxNodes = 24000;
const maxItems = 990;
const chunkLength = 8192;
const accessKeyFormat = /^\d{6}[A-Z0-9]{12}\d{2}55\d{22}$/;

export class NfePreviewError extends Error {
  constructor(code, message, statusCode = 422) {
    super(message);
    this.name = "NfePreviewError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

function requireStructure(condition, message) {
  if (!condition) throw new NfePreviewError("NFE_STRUCTURE_INVALID", message);
}

function readXml(xml) {
  if (typeof xml !== "string" && !(xml instanceof Uint8Array)) {
    throw new NfePreviewError("NFE_XML_REQUIRED", "Envie o XML em UTF-8.", 400);
  }
  const byteLength = typeof xml === "string" ? Buffer.byteLength(xml) : xml.byteLength;
  if (byteLength > MAX_NFE_XML_BYTES) {
    throw new NfePreviewError("NFE_XML_LIMIT", "O XML excede o tamanho permitido.", 413);
  }
  if (typeof xml === "string") return xml;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(xml);
  } catch {
    throw new NfePreviewError("NFE_XML_INVALID", "O XML deve estar codificado em UTF-8.");
  }
}

function parseXml(xml) {
  const reader = parser(true, { xmlns: true, strictEntities: true, maxTagDepth: maxDepth, unparsedEntities: false });
  const stack = [];
  let root;
  let nodeCount = 0;
  let declarationSeen = false;

  reader.ondoctype = () => {
    throw new NfePreviewError("NFE_XML_DTD_FORBIDDEN", "O XML não pode declarar DTD.");
  };
  reader.onprocessinginstruction = ({ name, body }) => {
    const declaration = /^version\s*=\s*(["'])1\.0\1(?:\s+encoding\s*=\s*(["'])UTF-8\2)?(?:\s+standalone\s*=\s*(["'])(?:yes|no)\3)?$/i;
    if (name !== "xml" || declarationSeen || root || !declaration.test(body.trim())) {
      throw new NfePreviewError("NFE_XML_INVALID", "Declaração XML incompatível.");
    }
    declarationSeen = true;
  };
  reader.onerror = () => {
    throw new NfePreviewError("NFE_XML_INVALID", "O XML está malformado ou contém conteúdo incompatível.");
  };
  reader.onopentag = ({ local, uri, attributes }) => {
    nodeCount += 1;
    if (nodeCount > maxNodes || stack.length >= maxDepth) {
      throw new NfePreviewError("NFE_XML_LIMIT", "O XML excede os limites de estrutura.", 413);
    }
    const node = { name: local, uri, attributes, children: [], text: "" };
    if (stack.length === 0) {
      requireStructure(root === undefined, "O XML precisa ter um único documento.");
      root = node;
    } else {
      stack.at(-1).children.push(node);
    }
    stack.push(node);
  };
  reader.onclosetag = () => stack.pop();
  reader.ontext = reader.oncdata = (value) => {
    const current = stack.at(-1);
    if (current) {
      current.text += value;
    } else {
      requireStructure(value.trim() === "", "Há texto fora do documento XML.");
    }
  };
  try {
    for (let start = 0; start < xml.length; start += chunkLength) {
      reader.write(xml.slice(start, start + chunkLength));
    }
    reader.close();
  } catch (error) {
    if (error instanceof NfePreviewError) throw error;
    throw new NfePreviewError("NFE_XML_INVALID", "O XML está malformado ou contém conteúdo incompatível.");
  }
  return root;
}

function children(node, name) {
  return node.children.filter((child) => child.name === name && child.uri === namespace);
}

function child(node, name, required = true) {
  const matches = children(node, name);
  requireStructure(matches.length <= 1 && (!required || matches.length === 1), `Elemento ${name} ausente ou duplicado.`);
  return matches[0];
}

function elementText(node, name, { required = true, pattern, maxLength = 120 } = {}) {
  const element = child(node, name, required);
  if (element == null) return null;
  const text = element.text.trim();
  requireStructure(element.children.length === 0 && text.length > 0 && text.length <= maxLength &&
    (!pattern || pattern.test(text)), `Conteúdo inválido em ${name}.`);
  return text;
}

function attribute(node, name) {
  const attribute = Object.hasOwn(node.attributes, name) ? node.attributes[name] : undefined;
  return attribute?.uri === "" ? attribute.value : undefined;
}

function readParty(party) {
  const cnpj = elementText(party, "CNPJ", { required: false, pattern: /^[A-Z0-9]{12}\d{2}$/ });
  const cpf = elementText(party, "CPF", { required: false, pattern: /^\d{11}$/ });
  requireStructure(Boolean(cnpj) !== Boolean(cpf) && child(party, "idEstrangeiro", false) === undefined,
    "A prévia exige CPF ou CNPJ brasileiro para cada parte.");
  return {
    identifier: cnpj ? { type: "CNPJ", value: cnpj } : { type: "CPF", value: cpf },
    name: elementText(party, "xNome", { required: false, maxLength: 60 }),
  };
}

function readItem(item, seen) {
  const numberText = attribute(item, "nItem");
  const number = Number(numberText);
  requireStructure(/^\d{1,3}$/.test(numberText ?? "") && number >= 1 && number <= maxItems && !seen.has(number),
    "Número de item inválido ou duplicado.");
  seen.add(number);
  const product = child(item, "prod");
  return {
    number,
    productCode: elementText(product, "cProd", { maxLength: 60 }),
    description: elementText(product, "xProd"),
    ncm: elementText(product, "NCM", { pattern: /^(?:00|\d{8})$/ }),
    cfop: elementText(product, "CFOP", { pattern: /^\d{4}$/ }),
    unit: elementText(product, "uCom", { maxLength: 6 }),
    quantity: elementText(product, "qCom", { pattern: /^\d{1,11}(?:\.\d{1,4})?$/ }),
    unitPrice: elementText(product, "vUnCom", { pattern: /^\d{1,11}(?:\.\d{1,10})?$/ }),
    productTotal: elementText(product, "vProd", { pattern: /^\d{1,13}\.\d{2}$/ }),
  };
}

export function parseNfePreview(xml) {
  const root = parseXml(readXml(xml));
  requireStructure(root?.uri === namespace && root?.name === "nfeProc", "Informe o XML processado nfeProc no namespace da NF-e.");
  const info = child(child(root, "NFe"), "infNFe");
  const protocolNode = child(root, "protNFe");
  const protocolInfo = child(protocolNode, "infProt");
  requireStructure([root, info, protocolNode].every((node) => attribute(node, "versao") === layoutVersion),
    "A prévia aceita o leiaute nfeProc 4.00.");
  const header = child(info, "ide");
  requireStructure(elementText(header, "mod") === "55", "A prévia é exclusiva para NF-e modelo 55.");
  const accessKey = elementText(protocolInfo, "chNFe", { pattern: accessKeyFormat });
  requireStructure(attribute(info, "Id") === `NFe${accessKey}`, "A chave no protocolo diverge da chave da NF-e.");
  const nfeEnvironment = elementText(header, "tpAmb", { pattern: /^[12]$/ });
  const protocolEnvironment = elementText(protocolInfo, "tpAmb", { pattern: /^[12]$/ });
  requireStructure(nfeEnvironment === protocolEnvironment, "O ambiente do protocolo diverge do ambiente da NF-e.");
  const details = children(info, "det");
  requireStructure(details.length >= 1 && details.length <= maxItems, "Quantidade de itens fora do limite da prévia.");
  const seenItems = new Set();
  return {
    verification: "unverified",
    layoutVersion,
    model: "55",
    accessKey,
    environment: nfeEnvironment,
    number: elementText(header, "nNF", { pattern: /^\d{1,9}$/ }),
    series: elementText(header, "serie", { pattern: /^\d{1,3}$/ }),
    issuedAt: elementText(header, "dhEmi", { pattern: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/ }),
    issuer: readParty(child(info, "emit")),
    recipient: readParty(child(info, "dest")),
    protocol: {
      number: elementText(protocolInfo, "nProt", { required: false, pattern: /^\d{15,17}$/ }),
      status: elementText(protocolInfo, "cStat", { pattern: /^\d{3,4}$/ }),
      reason: elementText(protocolInfo, "xMotivo", { required: false, maxLength: 255 }),
    },
    items: details.map((item) => readItem(item, seenItems)),
  };
}

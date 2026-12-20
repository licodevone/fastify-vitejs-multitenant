import assert from "node:assert/strict";
import test from "node:test";
import { MAX_NFE_XML_BYTES, parseNfePreview } from "./nfe.mjs";

const syntheticKey = "352612" + "ZZZZZZZZZZZZ00" + "55" + "0".repeat(22);
const item = (number) => `
    <det nItem="${number}"><prod>
      <cProd>SKU-SINTETICO-${number}</cProd><xProd>Válvula &amp; encaixe</xProd>
      <NCM>00000000</NCM><CFOP>0000</CFOP><uCom>UN</uCom>
      <qCom>1.2500</qCom><vUnCom>80.0000000000</vUnCom><vProd>100.00</vProd>
    </prod></det>`;
const xml = `<?xml version="1.0" encoding="UTF-8"?>
<nfeProc xmlns="http://www.portalfiscal.inf.br/nfe" versao="4.00">
  <NFe><infNFe Id="NFe${syntheticKey}" versao="4.00">
    <ide><mod>55</mod><nNF>000000123</nNF><serie>001</serie>
      <dhEmi>2026-12-20T10:00:00-03:00</dhEmi><tpAmb>2</tpAmb></ide>
    <emit><CNPJ>ZZZZZZZZZZZZ00</CNPJ><xNome>Emitente sintético</xNome></emit>
    <dest><CNPJ>AAAAAAAAAAAA00</CNPJ><xNome>Destinatário sintético</xNome></dest>
    ${item(1)}
    ${item(2)}
  </infNFe></NFe>
  <protNFe versao="4.00"><infProt><tpAmb>2</tpAmb><chNFe>${syntheticKey}</chNFe>
    <nProt>000000000000000</nProt><cStat>100</cStat><xMotivo>Protocolo sintético</xMotivo>
  </infProt></protNFe>
</nfeProc>`;

test("extrai uma prévia de NF-e com números e valores decimais preservados como texto", () => {
  const document = parseNfePreview(Buffer.from(xml));
  assert.equal(document.verification, "unverified");
  assert.equal(document.accessKey, syntheticKey);
  assert.equal(document.environment, "2");
  assert.equal(document.number, "000000123");
  assert.equal(document.issuer.identifier.value, "ZZZZZZZZZZZZ00");
  assert.equal(document.recipient.name, "Destinatário sintético");
  assert.equal(document.protocol.status, "100");
  assert.equal(document.items.length, 2);
  assert.deepEqual(document.items[0], {
    number: 1,
    productCode: "SKU-SINTETICO-1",
    description: "Válvula & encaixe",
    ncm: "00000000",
    cfop: "0000",
    unit: "UN",
    quantity: "1.2500",
    unitPrice: "80.0000000000",
    productTotal: "100.00",
  });
});

test("usa a URI do namespace e aceita XML prefixado", () => {
  const prefixed = xml.replaceAll(/<(\/?)([\w]+)(?=[\s>])/g, "<$1n:$2")
    .replace("xmlns=", "xmlns:n=");
  const document = parseNfePreview(prefixed);
  assert.equal(document.accessKey, syntheticKey);
  assert.throws(() => parseNfePreview(xml.replace("<mod>", '<mod xmlns="urn:fora-da-nfe">')),
    { code: "NFE_STRUCTURE_INVALID" });
});

test("rejeita modelo diferente, chaves e ambientes inconsistentes e elementos duplicados", () => {
  for (const invalid of [
    xml.replace("<mod>55</mod>", "<mod>65</mod>"),
    xml.replace(`Id="NFe${syntheticKey}"`, 'Id="NFe0"'),
    xml.replace("<infProt><tpAmb>2", "<infProt><tpAmb>1"),
    xml.replace('<det nItem="2"', '<det nItem="1"'),
    xml.replace("<mod>55</mod>", "<mod>55</mod><mod>55</mod>"),
  ]) {
    assert.throws(() => parseNfePreview(invalid), { code: "NFE_STRUCTURE_INVALID" });
  }
});

test("rejeita bytes malformados, documentos truncados e declarações DTD", () => {
  assert.throws(() => parseNfePreview(Buffer.from([0xff, 0xfe, 0xfd])), { code: "NFE_XML_INVALID" });
  assert.throws(() => parseNfePreview(xml.slice(0, -10)), { code: "NFE_XML_INVALID" });
  assert.throws(() => parseNfePreview('<?xml version="1.0"?>' + xml), { code: "NFE_XML_INVALID" });
  assert.throws(() => parseNfePreview(xml.replace('nItem="2"', 'nItem="2" nItem="3"')), { code: "NFE_XML_INVALID" });
  const xmlWithDtd = xml.replace("<nfeProc", "<!DOCTYPE nfeProc []>\n<nfeProc");
  assert.throws(() => parseNfePreview(xmlWithDtd), { code: "NFE_XML_DTD_FORBIDDEN" });
});

test("aplica limite de tamanho antes de analisar o XML", () => {
  assert.throws(() => parseNfePreview(Buffer.alloc(MAX_NFE_XML_BYTES + 1)), {
    code: "NFE_XML_LIMIT", statusCode: 413,
  });
});

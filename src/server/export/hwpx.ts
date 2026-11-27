import JSZip from "jszip";
import type { TreeNode } from "@/lib/mindmap/doc";
import { escapeXml, nodeLabel, noteLines, oneLine } from "./common";
import { HEADER_XML, SEC_PR } from "./hwpx-template/template";

const NS_SEC = 'xmlns:hs="http://www.hancom.co.kr/hwpml/2011/section" xmlns:hp="http://www.hancom.co.kr/hwpml/2011/paragraph"';
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes" ?>';

// Style ids defined in the fixed header (see hwpx-template/template.ts).
const CHAR = { body: 0, title: 5, h1: 6, h2: 7, h3: 8, note: 10 };
const PARA = { body: 0, title: 1, list: 7 };

/**
 * Minimal OWPML package: fixed styles (hwpx-template) + a generated section0.xml.
 * kordoc is intentionally not a dependency (see the task-16 report); output is validated with it offline.
 * Unverified until opened in Hangul (한글).
 */
export async function mapToHwpx(title: string, tree: TreeNode): Promise<Buffer> {
  let first = true;
  const para = (text: string, paraPr: number, charPr: number): string => {
    // The first paragraph of section0 carries the page/column definition.
    const lead = first ? SEC_PR : "";
    first = false;
    return `<hp:p paraPrIDRef="${paraPr}" styleIDRef="0"><hp:run charPrIDRef="${charPr}">${lead}<hp:t>${escapeXml(text)}</hp:t></hp:run></hp:p>`;
  };

  const paras: string[] = [para(oneLine(title), PARA.title, CHAR.title)];
  const walk = (n: TreeNode, depth: number) => {
    const label = nodeLabel(n);
    if (depth === 0) paras.push(para(label, PARA.body, CHAR.h1));
    else if (depth === 1) paras.push(para(label, PARA.body, CHAR.h2));
    else if (depth === 2) paras.push(para(label, PARA.body, CHAR.h3));
    else paras.push(para(`${"  ".repeat(depth - 3)}- ${label}`, PARA.list, CHAR.body));
    for (const l of noteLines(n)) paras.push(para(`${"  ".repeat(Math.max(depth - 2, 1))}${l}`, PARA.list, CHAR.note));
    for (const c of n.children) walk(c, depth + 1);
  };
  walk(tree, 0);

  const section = `${XML}\n<hs:sec ${NS_SEC}>\n${paras.join("\n")}\n</hs:sec>\n`;
  const hpf = `${XML}
<opf:package xmlns:opf="http://www.idpf.org/2007/opf/" xmlns:hpf="http://www.hancom.co.kr/schema/2011/hpf" xmlns:hh="http://www.hancom.co.kr/hwpml/2011/head">
  <opf:metadata>
    <opf:meta name="generator" content="stvision-mindmap"/>
  </opf:metadata>
  <opf:manifest>
    <opf:item id="header" href="Contents/header.xml" media-type="application/xml"/>
    <opf:item id="section0" href="Contents/section0.xml" media-type="application/xml"/>
  </opf:manifest>
  <opf:spine>
    <opf:itemref idref="header" linear="no"/>
    <opf:itemref idref="section0" linear="yes"/>
  </opf:spine>
</opf:package>
`;
  const container = `${XML}
<ocf:container xmlns:ocf="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:hpf="http://www.hancom.co.kr/schema/2011/hpf">
  <ocf:rootfiles>
    <ocf:rootfile full-path="Contents/content.hpf" media-type="application/hwpml-package+xml"/>
  </ocf:rootfiles>
</ocf:container>
`;
  const version = `${XML}\n<hv:HCFVersion xmlns:hv="http://www.hancom.co.kr/hwpml/2011/version" tagetApplication="WORDPROCESSOR" major="5" minor="1" micro="0" buildNumber="1" os="1" xmlVersion="1.4" application="stvision-mindmap" appVersion="1.0"/>\n`;

  const zip = new JSZip();
  const opt = { createFolders: false };
  // `mimetype` must be the first entry and stored uncompressed.
  zip.file("mimetype", "application/hwp+zip", { compression: "STORE", createFolders: false });
  zip.file("version.xml", version, opt);
  zip.file("META-INF/container.xml", container, opt);
  zip.file("Contents/content.hpf", hpf, opt);
  zip.file("Contents/header.xml", HEADER_XML, opt);
  zip.file("Contents/section0.xml", section, opt);
  zip.file("Preview/PrvText.txt", paras.join("").replace(/<[^>]+>/g, "").slice(0, 1000), opt);
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

import { readFile, writeFile } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import { marked } from "marked";

// The web workbench keeps its public tutorial URLs. The Markdown book is the source.
const files = {
  index: "01-项目介绍.md",
  "06-developer": "02-项目架构.md",
  "02-configuration": "03-本地部署与快速开始.md",
  "03-workbench": "04-项目流程讲解.md",
  "05-topics": "05-项目亮点.md",
  "07-highlights": "06-项目简历描述.md",
  "07-interview": "07-面试 Q&A.md",
  "07-case-study": "08-用一笔订单读懂调查链路.md",
  "05-dsh": "项目亮点/01-DSH 双入口与运行时集成.md",
  "05-agents": "项目亮点/02-多 Agent 分工与任务协调.md",
  "05-evidence": "项目亮点/03-只读取证与报告引用校验.md",
  "05-memory": "项目亮点/04-分层记忆与撤回传播.md",
  "05-context": "项目亮点/05-长上下文压缩与按需恢复.md",
  "05-budget": "项目亮点/06-模型计量与预算控制.md",
  "05-replay": "项目亮点/07-请求幂等与调查续查.md",
  "05-eval": "项目亮点/08-Agent 评测与对照实验.md",
  "07-contents": "README.md",
};
const source = resolve("项目笔记");
const output = resolve("docs/tutorial");
const routes = new Map(
  Object.entries(files).map(([route, file]) => [resolve(source, file), route]),
);
routes.set(resolve("README.md"), "index");

function markdownName(route) {
  return (route === "index" ? "README" : route) + ".md";
}

function publicLinks(markdown, file, extension) {
  return markdown.replace(
    /(!?)\[([^\]\n]+)\]\(([^)\s]+)\)/g,
    (original, image, label, url) => {
      if (/^(?:[a-z][\w+.-]*:|#|\/\/)/i.test(url)) return original;
      const [pathname, fragment] = url.split("#");
      const target = resolve(dirname(file), decodeURIComponent(pathname));
      const route = routes.get(target);
      if (route) {
        const page = extension === "md" ? markdownName(route) : route + ".html";
        return `[${label}](${page}${fragment ? "#" + fragment : ""})`;
      }
      const asset = relative(output, target).split(sep).join("/");
      if (asset.startsWith("assets/") || asset === "installer.example.json") {
        return `${image}[${label}](${asset})`;
      }
      // Source links work in the archive. The server only publishes the book.
      return `${label}（\`${relative(process.cwd(), target).split(sep).join("/")}\`）`;
    },
  );
}

const css = `
*{box-sizing:border-box}body{max-width:880px;margin:0 auto;padding:24px clamp(16px,5vw,48px) 50px;color:#24342f;font:17px/1.75 system-ui,sans-serif}
h1,h2,h3{line-height:1.35}h2{margin-top:1.6em}a{color:#17664e;text-underline-offset:3px}
nav{display:flex;flex-wrap:wrap;gap:6px 18px;border-bottom:1px solid #ddd;padding-bottom:12px}
img{display:block;max-width:100%;height:auto;margin:18px auto}pre{padding:14px;background:#edf2ef;overflow:auto}
code,td,a{overflow-wrap:anywhere}table{border-collapse:collapse;width:100%}th,td{padding:6px;text-align:left;vertical-align:top;border-bottom:1px solid #ddd}
`;
await writeFile(resolve(output, "book.css"), css.trim() + "\n");

for (const [route, name] of Object.entries(files)) {
  const file = resolve(source, name);
  const input = await readFile(file, "utf8");
  const title = input
    .split("\n")[0]
    .replace(/^#\s+/, "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  let index = 0;
  const body = marked
    .parse(publicLinks(input, file, "html"))
    .replace(/<h2>(.*?)<\/h2>/g, (_, heading) => {
      const id =
        heading === "可直接放入简历的短版"
          ? "short"
          : heading.startsWith("面试开场")
            ? "opening"
            : "s" + ++index;
      return `<h2 id="${id}">${heading}</h2>`;
    });
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><link rel="icon" href="data:,"><link rel="stylesheet" href="book.css"></head><body><nav aria-label="教程导航"><a href="07-contents.html">文档目录</a><a href="${markdownName(route)}">Markdown 原文</a></nav><main>${body}</main></body></html>\n`;
  await writeFile(resolve(output, route + ".html"), html);
  await writeFile(
    resolve(output, markdownName(route)),
    publicLinks(input, file, "md"),
  );
}

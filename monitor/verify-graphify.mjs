import { existsSync, readFileSync } from "node:fs";

const graphPath = "C:\\Users\\Jaydon\\local-aide\\graphify-out\\graph.json";
const reportPath = "C:\\Users\\Jaydon\\local-aide\\graphify-out\\GRAPH_REPORT.md";
if (!existsSync(graphPath) || !existsSync(reportPath)) {
  console.error("Missing graphify-out files");
  process.exit(1);
}
const g = JSON.parse(readFileSync(graphPath, "utf8"));
const nodeCount = Array.isArray(g.nodes) ? g.nodes.length : Object.keys(g.nodes || {}).length;
if (nodeCount < 5) {
  console.error("Graph too small:", nodeCount);
  process.exit(1);
}
console.log(`Graphify nodes=${nodeCount}`);
console.log("GRAPHIFY_VERIFIED_OK");

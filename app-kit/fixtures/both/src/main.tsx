import { createRoot } from "react-dom/client";
import { useEffect, useState } from "react";
import "./style.css";
function App() {
  const [rows, setRows] = useState<string[]>([]);
  useEffect(() => { (async () => {
    const mcp = await window.live.use("mcp");
    if (!mcp) return;
    const text = await mcp.call("fake", "echo", { text: "Þórður" });
    setRows([text]);
  })(); }, []);
  return <ul>{rows.map((r) => <li key={r}>{r}</li>)}</ul>;
}
createRoot(document.getElementById("root")!).render(<App />);

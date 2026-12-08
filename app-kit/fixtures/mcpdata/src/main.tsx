import { createRoot } from "react-dom/client";
import { useEffect, useState } from "react";
function App() {
  const [rooms, setRooms] = useState<string[]>([]);
  useEffect(() => { (async () => {
    const mcp = await window.live.use("mcp");
    if (!mcp) return;
    setRooms(JSON.parse(await mcp.call("fake", "rooms", {})) as string[]);
  })(); }, []);
  return <ul>{rooms.map((r) => <li key={r}>{r}</li>)}</ul>;
}
createRoot(document.getElementById("root")!).render(<App />);

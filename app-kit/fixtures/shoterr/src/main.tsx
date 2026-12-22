import { createRoot } from "react-dom/client";
console.error("broken on purpose");
fetch("https://example.com/").then(() => console.log("NETWORK REACHED"), () => console.log("network blocked"));
createRoot(document.getElementById("root")!).render(<p>Villa á síðu</p>);
throw new Error("thrown on purpose");

import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { startup } from "./configuration";

const root = ReactDOM.createRoot(document.getElementById("root") as HTMLElement);
startup().then(profiles => {
    if (profiles === null) return;
    root.render(<React.StrictMode><App initialProfiles={profiles} /></React.StrictMode>);
}).catch(error => {
    void getCurrentWindow().show();
    root.render(<main><section role="alert" className="card">
        <h1>Cannot load configuration</h1>
        <p>{String(error)}</p>
        <button onClick={() => location.reload()}>Retry</button>
        <button onClick={() => void getCurrentWindow().close()}>Close</button>
    </section></main>);
});

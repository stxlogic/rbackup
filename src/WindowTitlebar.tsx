import { getCurrentWindow } from "@tauri-apps/api/window";
import type { ReactNode } from "react";

export default function WindowTitlebar({ children }: { children?: ReactNode }) {
    const window = getCurrentWindow();
    const controls = <>
        <button type="button" aria-label="Minimize window" onClick={() => void window.minimize()}>
            <svg aria-hidden="true" viewBox="0 0 16 16"><path d="M3 8h10" /></svg>
        </button>
        <button type="button" aria-label="Maximize or restore window" onClick={() => void window.toggleMaximize()}>
            <svg aria-hidden="true" className="titlebar-maximize" viewBox="0 0 16 16"><rect x="3" y="3" width="10" height="10" rx="1" /></svg>
            <svg aria-hidden="true" className="titlebar-restore" viewBox="0 0 16 16"><path d="M6 3h7v7M3 6h7v7H3z" /></svg>
        </button>
        <button type="button" className="titlebar-close" aria-label="Close window" onClick={() => void window.close()}>
            <svg aria-hidden="true" viewBox="0 0 16 16"><path d="m4 4 8 8m0-8-8 8" /></svg>
        </button>
    </>;

    return <div className="window-titlebar">
        <div className="titlebar-controls titlebar-controls-leading">{controls}</div>
        <div className="titlebar-app-controls">{children}</div>
        <div className="titlebar-drag" data-tauri-drag-region
            onMouseDown={event => {
                if (event.button === 0 && event.detail === 1) {
                    void window.startDragging().catch(() => {});
                }
            }}
            onDoubleClick={() => void window.toggleMaximize().catch(() => {})} />
        <div className="titlebar-controls titlebar-controls-trailing">{controls}</div>
    </div>;
}

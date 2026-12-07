import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";

const statuses = {
    unverified: { label: "Unverified", detail: "No completed integrity check covers this item.", tone: "" },
    structureVerified: { label: "Structure", detail: "Repository metadata and references passed the check. Stored file contents were not read.", tone: "result-success" },
    dataVerified: { label: "Healthy", detail: "The full data check passed. Restic read and verified the stored data.", tone: "result-success" },
    issuesFound: { label: "Issues", detail: "The last completed check found integrity errors. See Logs for details.", tone: "result-error" },
    checkIncomplete: { label: "Incomplete", detail: "The last check did not finish. See Logs for details.", tone: "result-warning" },
};

export type HealthCheck = { status: Exclude<keyof typeof statuses, "unverified">; time: number };

type CheckOptions = {
    scope: "snapshot" | "repository";
    snapshotLabel?: string;
    disabled: boolean;
    structureDisabledReason?: string;
    onCheck: (readData: boolean) => void;
};

export function CheckMenu({ scope, snapshotLabel, disabled, structureDisabledReason, onCheck, children, detail, statusLabel }: CheckOptions & {
    children?: ReactNode;
    detail?: string;
    statusLabel?: string;
}) {
    const id = useId();
    const button = useRef<HTMLButtonElement>(null);
    const menu = useRef<HTMLDivElement>(null);
    const point = useRef<{ x: number; y: number } | null>(null);
    const [open, setOpen] = useState(false);
    const menuLabel = scope === "snapshot" ? `Check snapshot ${snapshotLabel}` : "Check repository";
    const target = snapshotLabel ? `snapshot ${snapshotLabel}` : "repository";

    useEffect(() => {
        if (!open) return;
        function dismiss(event: Event) {
            if (event.target instanceof Node && menu.current?.contains(event.target)) return;
            if (event.type === "pointerdown" && event.target instanceof Node && button.current?.contains(event.target)) return;
            menu.current?.hidePopover();
        }
        document.addEventListener("pointerdown", dismiss);
        window.addEventListener("scroll", dismiss, true);
        window.addEventListener("resize", dismiss);
        return () => {
            document.removeEventListener("pointerdown", dismiss);
            window.removeEventListener("scroll", dismiss, true);
            window.removeEventListener("resize", dismiss);
        };
    }, [open]);

    const position = useCallback(() => {
        if (!button.current || !menu.current) return;
        const anchor = button.current.getBoundingClientRect();
        const popover = menu.current;
        const { x, y } = point.current ?? { x: anchor.left, y: anchor.bottom };
        const above = point.current?.y ?? anchor.top;
        const maxX = document.documentElement.clientWidth - popover.offsetWidth - 8;
        const maxY = window.innerHeight - popover.offsetHeight - 8;
        popover.style.left = `${Math.max(8, Math.min(x, maxX))}px`;
        popover.style.top = `${y + 4 <= maxY ? Math.max(8, y + 4) : Math.max(8, Math.min(above - popover.offsetHeight - 4, maxY))}px`;
        popover.setAttribute("data-positioned", "");
    }, []);

    useEffect(() => {
        if (!snapshotLabel || disabled) return;
        const row = button.current?.closest("tr");
        if (!row) return;
        function openRowMenu(event: MouseEvent) {
            if (!menu.current || button.current?.matches(":disabled")
                || (event.target instanceof Node && menu.current.contains(event.target))) return;
            event.preventDefault();
            point.current = { x: event.clientX, y: event.clientY };
            menu.current.showPopover();
            position();
        }
        row.addEventListener("contextmenu", openRowMenu);
        return () => row.removeEventListener("contextmenu", openRowMenu);
    }, [snapshotLabel, disabled, position]);

    function close() {
        menu.current?.hidePopover();
        button.current?.focus({ preventScroll: true });
    }

    function choose(readData: boolean) {
        close();
        onCheck(readData);
    }

    return <>
        <button ref={button} type="button" className={children ? "health-trigger" : undefined}
            popoverTarget={id} disabled={disabled} aria-expanded={open} aria-haspopup="menu"
            aria-label={statusLabel ? `${statusLabel}. Integrity checks for ${target}` : undefined}
            title={detail} aria-description={detail}
            onClick={() => { point.current = null; }}
            onContextMenu={event => {
                if (snapshotLabel || disabled || !menu.current) return;
                event.preventDefault();
                point.current = event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : null;
                menu.current.showPopover();
                position();
                menu.current.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
            }}>
            {children ?? "Run integrity check"}
            <svg className="health-chevron" viewBox="0 0 12 12" aria-hidden="true">
                <path d="m3 4.5 3 3 3-3" />
            </svg>
        </button>
        <div ref={menu} id={id} popover="manual" className="health-menu" role="menu" aria-label={menuLabel}
            onToggle={event => {
                const isOpen = event.newState === "open";
                setOpen(isOpen);
                if (!isOpen) {
                    event.currentTarget.removeAttribute("data-positioned");
                    return;
                }
                position();
                event.currentTarget.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
            }}
            onBlur={event => {
                if (!event.currentTarget.contains(event.relatedTarget) && event.relatedTarget !== button.current) {
                    event.currentTarget.hidePopover();
                }
            }}
            onKeyDown={event => {
                if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    close();
                    return;
                }
                if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
                event.preventDefault();
                const options = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
                const current = options.findIndex(option => option === document.activeElement);
                const next = event.key === "Home" ? 0 : event.key === "End" ? options.length - 1
                    : (current + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length;
                options[next]?.focus();
            }}>
            <div role="presentation" className="health-menu-scope">{menuLabel}</div>
            <button type="button" role="menuitem" disabled={!!structureDisabledReason} onClick={() => choose(false)}>
                <strong>Structure only</strong>
                <span>{structureDisabledReason ?? "Check metadata and references"}</span>
            </button>
            <button type="button" role="menuitem" onClick={() => choose(true)}>
                <strong>Full data</strong>
                <span>Read and verify stored data</span>
            </button>
        </div>
    </>;
}

export default function HealthStatus({ check, options, verifying = false }: {
    check?: HealthCheck | null;
    options?: CheckOptions;
    verifying?: boolean;
}) {
    const status = verifying
        ? { label: "Verifying", detail: "An integrity check is running.", tone: "result-progress" }
        : statuses[check?.status ?? "unverified"];
    const date = !options?.snapshotLabel && check && new Date(check.time * 1000);
    const label = <span className={`health-label ${status.tone}`}>{status.label}</span>;
    return <div className="health-status">
        {options ? <CheckMenu {...options} disabled={options.disabled || verifying} detail={status.detail} statusLabel={status.label}>
            {label}
        </CheckMenu> : <span tabIndex={0} title={status.detail} aria-description={status.detail}>{label}</span>}
        {date && <time dateTime={date.toISOString()}>{date.toLocaleString()}</time>}
    </div>;
}

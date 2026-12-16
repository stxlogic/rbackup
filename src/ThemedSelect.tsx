import { useId, useRef } from "react";

export type SelectOption = { value: string; label: string };

/** A compact select control that reuses the theme picker's popover menu. */
export default function ThemedSelect({ value, options, onChange, ariaLabel, disabled = false, className = "" }: {
    value: string;
    options: SelectOption[];
    onChange: (value: string) => void;
    ariaLabel: string;
    disabled?: boolean;
    className?: string;
}) {
    const id = useId();
    const trigger = useRef<HTMLButtonElement>(null);
    const menu = useRef<HTMLDivElement>(null);
    const selected = options.find(option => option.value === value) ?? options[0];
    return <div className={`themed-select ${className}`}>
        <button ref={trigger} type="button" className="themed-select-trigger" aria-label={ariaLabel} aria-haspopup="menu"
            aria-controls={`select-menu-${id}`} disabled={disabled} popoverTarget={`select-menu-${id}`}
            onKeyDown={event => {
                if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); menu.current?.showPopover(); }
            }}>
            <span>{selected?.label ?? "Select…"}</span>
            <svg aria-hidden="true" viewBox="0 0 12 12"><path d="m2 4 4 4 4-4" /></svg>
        </button>
        <div ref={menu} id={`select-menu-${id}`} className="theme-menu option-menu" popover="auto" role="menu" aria-label={ariaLabel}
            onToggle={event => {
                const panel = event.currentTarget;
                if (!panel.matches(":popover-open") || !trigger.current) return;
                const rect = trigger.current.getBoundingClientRect();
                panel.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - panel.offsetWidth - 8))}px`;
                panel.style.top = `${Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - panel.offsetHeight - 8))}px`;
                panel.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus();
            }}
            onKeyDown={event => {
                const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button"));
                const index = items.indexOf(document.activeElement as HTMLButtonElement);
                const next = ({ ArrowDown: (index + 1) % items.length, ArrowUp: (index + items.length - 1) % items.length,
                    Home: 0, End: items.length - 1 } as Record<string, number>)[event.key];
                if (next !== undefined) { event.preventDefault(); items[next]?.focus(); }
                else if (event.key === "Tab") event.currentTarget.hidePopover();
            }}>
            {options.map(option => <button key={option.value} type="button" role="menuitemradio" tabIndex={-1}
                aria-checked={option.value === value} onClick={() => { onChange(option.value); menu.current?.hidePopover(); trigger.current?.focus(); }}>
                {option.label}
                {option.value === value && <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor"
                    strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m3 8 3 3 7-7" /></svg>}
            </button>)}
        </div>
    </div>;
}

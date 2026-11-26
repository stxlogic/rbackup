import { useId, type ReactNode, type RefObject } from "react";

type Props = {
    dialogRef: RefObject<HTMLDialogElement | null>;
    title: string;
    children: ReactNode;
    confirmLabel: string;
    destructive?: boolean;
    confirmDisabled?: boolean;
    onConfirm: () => void;
};

export default function RepositoryDialog({ dialogRef, title, children, confirmLabel, destructive, confirmDisabled, onConfirm }: Props) {
    const titleId = useId();
    const descriptionId = useId();
    return <dialog ref={dialogRef} className="repository-dialog" aria-labelledby={titleId} aria-describedby={descriptionId}>
        <h2 id={titleId}>{title}</h2>
        <div id={descriptionId} className="repository-dialog-body">{children}</div>
        <div className="repository-dialog-actions">
            <button type="button" onClick={() => dialogRef.current?.close()}>Cancel</button>
            <button type="button" disabled={confirmDisabled} className={destructive ? "danger" : "primary"} onClick={() => {
                dialogRef.current?.close();
                onConfirm();
            }}>{confirmLabel}</button>
        </div>
    </dialog>;
}

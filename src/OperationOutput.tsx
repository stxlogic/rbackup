import { useMemo } from "react";
import { formatOperationOutput } from "./formatOperationOutput";

export default function OperationOutput({ output, empty, compact = false }: { output: string; empty: string; compact?: boolean }) {
    const formatted = useMemo(() => formatOperationOutput(output, compact), [output, compact]);
    return output.trim() ? <>
        <pre tabIndex={0}>{formatted || "No formatted fields. See raw output."}</pre>
        <details><summary>Raw output (original order)</summary><pre tabIndex={0}>{output}</pre></details>
    </> : <p>{empty}</p>;
}

/** Restic exit 10 indicates a missing config. Require a recognizable missing-object
 * error before offering creation because some backends wrap other open failures. */
export function isMissingRepository(code: number, output: string): boolean {
    if (code !== 10) return false;
    const reason = output.split(/Is there a repository at the following location\?/i)[0];
    return /repository does not exist/i.test(reason)
        && !/access\s*denied|permission\s*denied|forbidden|unauthorized|no such bucket|NoSuchBucket|authentication|host key|connection refused|timed out|no such host|network is unreachable/i.test(reason)
        && /no such file or directory|file does not exist|no such file|NoSuchKey|specified key does not exist|blobnotfound|objectnotfound/i.test(reason);
}

/** A staged credential is only eligible for the destination it was created for. */
export function pendingPasswordFile(value: string | null, repository?: string): string {
    if (!value) return "";
    try {
        const pending = JSON.parse(value);
        return (repository === undefined || pending?.repository === repository) && typeof pending?.passwordFile === "string" ? pending.passwordFile : "";
    } catch {
        return "";
    }
}

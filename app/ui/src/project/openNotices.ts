export function openNotices(warnings: readonly string[]) {
  const assets = new Set<number>(), details: string[] = [];
  const notices: { message: string; detail?: string }[] = [];
  for (const warning of warnings) {
    const asset = /^Audio asset (\d+): its sample (?:is missing|"[\s\S]*" could not be decoded)/.exec(warning);
    const row = /^Channel "([\s\S]*)": its sample is missing from the project file\./.exec(warning);
    if (asset) { assets.add(Number(asset[1])); details.push(warning); }
    else if (row) notices.push({ message: `The sound for ${row[1]} is missing. Find the file to hear it again.`, detail: warning });
    else notices.push({ message: warning });
  }
  return { notices, assets, detail: details.join(" ") };
}

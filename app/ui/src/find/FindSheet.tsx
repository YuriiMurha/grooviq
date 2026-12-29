import { useState } from "react";
import { Icon } from "../kit/icons";
import { SearchDialog } from "../kit/SearchDialog";
import { catalogue, suggestions, type Result } from "./catalogue";
import { indexCommands } from "./match";
import "./sheet.css";

function search(query: string) {
  return indexCommands(catalogue(navigator.platform), suggestions())(query);
}

export default function FindSheet({ close, pick }: { close: () => void; pick: (item: Result, reveal: boolean) => boolean }) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState(() => search(""));
  return <SearchDialog label="Find anything" query={query} results={results}
    onQuery={text => { setQuery(text); setResults(search(text)); }}
    onPick={(item, reveal) => { if (!pick(item, reveal)) setResults(search(query)); }} onClose={close}>
    {item => <>
      <Icon name={item.icon} />
      <span className="find-name">{item.label}</span>
      <span className="find-place">{item.place}</span>
      {item.shortcut && <kbd>{item.shortcut}</kbd>}
      {item.disabled && <small>{item.disabled}</small>}
    </>}
  </SearchDialog>;
}

import { useState } from "react";
import { Icon } from "../kit/icons";
import { SearchDialog } from "../kit/SearchDialog";
import { catalogue, suggestions, type Result } from "./catalogue";
import { bindingFor } from "./bindings";
import { indexCommands } from "./match";
import "./sheet.css";

function search(query: string) {
  return indexCommands(catalogue(navigator.platform), suggestions())(query);
}

export default function FindSheet({ close, pick }: { close: () => void; pick: (item: Result, reveal: boolean) => boolean }) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState(() => search(""));
  const [notice, setNotice] = useState("");
  function refused(item: Result) {
    const current = bindingFor(item.id);
    setResults(search(query));
    setNotice(current?.disabled ?? current?.label ?? item.disabled ?? "That action is no longer available.");
  }
  return <SearchDialog label="Find anything" query={query} results={results} notice={notice}
    onQuery={text => { setNotice(""); setQuery(text); setResults(search(text)); }}
    onPick={(item, reveal) => { if (!pick(item, reveal)) refused(item); }} onClose={close}>
    {item => <>
      <Icon name={item.icon} />
      <span className="find-name">{item.label}</span>
      <span className="find-place">{item.place}</span>
      {item.shortcut && <kbd>{item.shortcut}</kbd>}
      {item.disabled && <small>{item.disabled}</small>}
    </>}
  </SearchDialog>;
}

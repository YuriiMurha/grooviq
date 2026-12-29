import { useMemo, useState } from "react";
import { Icon } from "../kit/icons";
import { SearchDialog } from "../kit/SearchDialog";
import { catalogue, suggestions, type Result } from "./catalogue";
import { indexCommands } from "./match";
import "./sheet.css";

export default function FindSheet({ close, pick }: { close: () => void; pick: (item: Result, reveal: boolean) => void }) {
  const [query, setQuery] = useState("");
  const [search] = useState(() => indexCommands(catalogue(navigator.platform), suggestions()));
  const results = useMemo(() => search(query), [query, search]);
  return <SearchDialog label="Find anything" query={query} results={results} onQuery={setQuery} onPick={pick} onClose={close}>
    {item => <>
      <Icon name={item.icon} />
      <span className="find-name">{item.label}</span>
      <span className="find-place">{item.place}</span>
      {item.shortcut && <kbd>{item.shortcut}</kbd>}
      {item.disabled && <small>{item.disabled}</small>}
    </>}
  </SearchDialog>;
}

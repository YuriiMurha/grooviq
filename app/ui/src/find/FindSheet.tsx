import { useContext, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { ProjectContext } from "../project/context";
import { bindingFor, useFindGroup } from "./bindings";
import { closedMixer } from "./mixer";
import { Icon } from "../kit/icons";
import { SearchDialog } from "../kit/SearchDialog";
import { catalogue, suggestions, type Result } from "./catalogue";
import { indexCommands } from "./match";
import "./sheet.css";

function search(query: string) {
  return indexCommands(catalogue(navigator.platform), suggestions())(query);
}

interface Props {
  close: () => void;
  pick: (item: Result, reveal: boolean) => boolean;
  error: (message: string) => void;
}

export default function FindSheet({ close, pick, error }: Props) {
  const context = useContext(ProjectContext);
  const [mixer] = useState(() => context && !bindingFor("mix/add") ? closedMixer(context, error) : null);
  useFindGroup("fx", mixer?.rows ?? null);
  const request = useRef(0);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState(() => search(""));
  const [notice, setNotice] = useState("");
  function refused(item: Result, reveal: boolean) {
    const current = bindingFor(item.id);
    setResults(search(query));
    setNotice(reveal ? "This can’t be shown on the screen." : current?.disabled ?? current?.label ?? item.disabled ?? "That action is no longer available.");
  }
  const refresh = useEffectEvent(() => setResults(search(query)));
  useLayoutEffect(() => () => { request.current++; }, []);
  useEffect(() => {
    let alive = true;
    void mixer?.refresh().then(() => { if (alive) refresh(); });
    return () => { alive = false; };
  }, [mixer]);

  async function choose(item: Result, reveal: boolean) {
    const current = ++request.current;
    if (mixer && item.id.startsWith("fx/") && !reveal && !item.disabled) {
      setNotice("Checking the mixer track…");
      await mixer.refresh();
    }
    if (current === request.current && !pick(item, reveal)) refused(item, reveal);
  }
  return <SearchDialog label="Find anything" query={query} results={results} notice={notice}
    onMove={() => { request.current++; setNotice(""); }}
    onQuery={text => { request.current++; setNotice(""); setQuery(text); setResults(search(text)); }}
    onPick={choose} onClose={close}>
    {item => <>
      <Icon name={item.icon} />
      <span className="find-name">{item.label}</span>
      <span className="find-place">{item.place}</span>
      {item.shortcut && <kbd>{item.shortcut}</kbd>}
      {item.disabled && <small>{item.disabled}</small>}
    </>}
  </SearchDialog>;
}

import { Autocomplete } from "@base-ui/react/autocomplete";
import { Dialog } from "@base-ui/react/dialog";
import { useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Icon } from "./icons";

interface Item {
  id: string;
  label: string;
  disabled?: string;
  canReveal: boolean;
}

interface Props<T extends Item> {
  label: string;
  query: string;
  notice: string;
  results: readonly T[];
  onMove: () => void;
  onQuery: (query: string) => void;
  onPick: (item: T, reveal: boolean) => void;
  onClose: () => void;
  children: (item: T) => ReactNode;
}

export function SearchDialog<T extends Item>({ label, query, notice, results, onMove, onQuery, onPick, onClose, children }: Props<T>) {
  const input = useRef<HTMLInputElement>(null);
  const marked = useRef<T | undefined>(undefined);
  const help = useId();
  const scroller = useRef<HTMLDivElement>(null);
  const [limit, setLimit] = useState(16);
  const visible = useMemo(() => results.slice(0, limit), [results, limit]);
  useLayoutEffect(() => { input.current?.focus({ preventScroll: true }); }, []);
  useLayoutEffect(() => { scroller.current?.scrollTo(0, 0); }, [query]);
  return <Dialog.Root open onOpenChange={open => { if (!open) onClose(); }}>
    <Dialog.Portal>
      <Dialog.Backdrop className="find-shade" />
      <Dialog.Popup className="find-sheet" aria-label={label} aria-modal="true" initialFocus={input} finalFocus={false}>
        <Autocomplete.Root<T> inline open autoHighlight="always" keepHighlight loopFocus={false} filteredItems={visible}
          itemToStringValue={item => item.label} value={query} onValueChange={value => { setLimit(16); onQuery(value); }}
          onItemHighlighted={(item, details) => {
            if (details.reason !== "none" && item?.id !== marked.current?.id) onMove();
            marked.current = item;
            if (details.index >= limit - 2 && limit < results.length) setLimit(limit + 16);
          }}>
          <div className="find-field">
            <Icon name="search" />
            <Autocomplete.Input ref={input} aria-label={label} placeholder={label} aria-describedby={help}
              onKeyDown={event => {
                // Base UI normally activates the first option on Space in an empty input.
                if (event.key === " " || event.nativeEvent.isComposing || event.keyCode === 229) {
                  event.preventBaseUIHandler();
                  return;
                }
                if (event.key !== "Enter" || event.altKey || event.metaKey || event.ctrlKey) return;
                event.preventBaseUIHandler();
                event.preventDefault();
                const item = marked.current && results.includes(marked.current) ? marked.current : results[0];
                if (item && !event.repeat) onPick(item, event.shiftKey);
              }} />
            <Dialog.Close aria-label="Close search">Esc</Dialog.Close>
          </div>
          <div className="find-results" ref={scroller} onScroll={event => {
            const node = event.currentTarget;
            if (node.scrollHeight - node.clientHeight - node.scrollTop < 100 && limit < results.length) setLimit(limit + 16);
          }}>
            <Autocomplete.List aria-label="Results">
              {visible.map((item, index) => <Autocomplete.Item key={item.id} index={index} value={item}
                className="find-row" aria-setsize={results.length} aria-posinset={index + 1} aria-disabled={!!item.disabled}
                onClick={event => { event.preventBaseUIHandler(); onPick(item, false); }}>
                {children(item)}
              </Autocomplete.Item>)}
            </Autocomplete.List>
            <div className="find-targets">
              {visible.map(item => <button type="button" key={item.id} tabIndex={-1} disabled={!item.canReveal}
                title="Show where · Shift+Enter" aria-label={`Show where ${item.label} is`}
                onClick={() => onPick(item, true)}><Icon name="locate-fixed" /></button>)}
            </div>
          </div>
          <footer>
            <Autocomplete.Status>{notice || (results.length ? `${results.length} result${results.length === 1 ? "" : "s"}` : "Nothing by that name.")}</Autocomplete.Status>
            <span id={help}><kbd>Enter</kbd> Run <kbd>Shift+Enter</kbd> Show where</span>
          </footer>
        </Autocomplete.Root>
      </Dialog.Popup>
    </Dialog.Portal>
  </Dialog.Root>;
}

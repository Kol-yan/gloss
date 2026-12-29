"use client";

import { useEffect, useRef, useState } from "react";
import { AccessUnavailable } from "@/components/workspace-access";
import { LoadError, LoadingState } from "@/components/load-states";
import { hideGrammarPoint, isUnauthorized, listGrammarPoints, listWords, setWordStatus, undoWordMove, type ApiResult } from "@/features/api/client";
import { useAccess } from "@/features/api/use-access";
import type { GrammarPoint, GrammarPointsResponse, LearningWord, WordStatus, WordsQuery, WordsResponse } from "@/shared/contracts";
import { ExpressionsScreen, type MoveNotice, type WordMove } from "./expressions-screen";
import type { WordsTab } from "./grammar-points";

const MOVE_NOTICE: Record<WordMove["status"], string> = {
  ready: "marked as known.",
  hidden: "hidden from practice.",
  learning: "moved back to learning.",
};

type StateFilter = WordStatus | "all";
type SortOrder = WordsQuery["sort"];

// Loads the learner's words again whenever the search, state or order changes.
export function ExpressionsSession() {
  const { sessionRevision } = useAccess();
  const [search, setSearch] = useState("");
  const [querySearch, setQuerySearch] = useState("");
  const [status, setStatus] = useState<StateFilter>("all");
  const [sort, setSort] = useState<SortOrder>("recent");
  const [retry, setRetry] = useState(0);
  const [moveNotice, setMoveNotice] = useState<MoveNotice | null>(null);
  const [tab, setTab] = useState<WordsTab>("words");
  const [grammarRetry, setGrammarRetry] = useState(0);
  const [grammar, setGrammar] = useState<{ key: string; result: ApiResult<GrammarPointsResponse> } | null>(null);
  const grammarKey = JSON.stringify([sessionRevision, grammarRetry]);
  const noticeCount = useRef(0);
  const [loaded, setLoaded] = useState<{ key: string; result: ApiResult<WordsResponse> } | null>(null);
  const key = JSON.stringify([querySearch, status, sort, sessionRevision, retry]);

  useEffect(() => {
    const timer = window.setTimeout(() => setQuerySearch(search.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    let active = true;
    void listWords({
      search: querySearch,
      status: status === "all" ? undefined : status,
      sort,
    }).then((result) => {
      if (active) setLoaded({ key, result });
    });
    return () => { active = false; };
  }, [key, querySearch, status, sort]);

  // Grammar points load when the tab is opened, and again after a change.
  useEffect(() => {
    if (tab !== "grammar") return;
    let active = true;
    void listGrammarPoints().then((result) => {
      if (active) setGrammar({ key: grammarKey, result });
    });
    return () => { active = false; };
  }, [tab, grammarKey]);

  const showNotice = (notice: Omit<MoveNotice, "id">) => {
    noticeCount.current += 1;
    setMoveNotice({ ...notice, id: noticeCount.current });
  };
  const dismissNotice = () => setMoveNotice(null);

  // A move that fails leaves the word where it was and says so, with a way to
  // try again. A move that works offers one undo; the server puts the word back
  // exactly as it was (rung and next review included).
  function hideGrammar(point: GrammarPoint) {
    void hideGrammarPoint(point.id).then((result) => {
      if (!result.ok) {
        showNotice({
          text: `We couldn't hide “${point.title}”. Try again.`,
          failed: true,
          retry: () => hideGrammar(point),
        });
        return;
      }
      setGrammarRetry((value) => value + 1);
    });
  }

  function undoMove(item: LearningWord) {
    const text = item.expression.text;
    void undoWordMove(item.expression.id).then((result) => {
      if (!result.ok) {
        showNotice({ text: `We couldn't move “${text}”. Try again.`, failed: true, retry: () => undoMove(item) });
        return;
      }
      setRetry((value) => value + 1);
      setMoveNotice(null);
    });
  }

  function moveWord(item: LearningWord, next: WordMove["status"]) {
    void setWordStatus(item.expression.id, next).then((result) => {
      if (!result.ok) {
        showNotice({
          text: `We couldn't move “${item.expression.text}”. Try again.`,
          failed: true,
          retry: () => moveWord(item, next),
        });
        return;
      }
      setRetry((value) => value + 1);
      showNotice({ text: `“${item.expression.text}” ${MOVE_NOTICE[next]}`, undo: () => undoMove(item) });
    });
  }

  const currentResult = loaded?.key === key ? loaded.result : null;
  const result = currentResult ?? (loaded?.result.ok ? loaded.result : null);
  if (!result) return <LoadingState label="Loading your words" />;
  if (!result.ok) {
    if (isUnauthorized(result)) return <AccessUnavailable />;
    return (
      <LoadError title="We couldn't load your words" onRetry={() => setRetry((value) => value + 1)}>
        Check your connection and try again.
      </LoadError>
    );
  }

  return (
    <ExpressionsScreen
      items={result.data.words}
      nextUp={result.data.nextUp}
      isLoading={currentResult === null}
      search={search}
      status={status}
      sort={sort}
      onSearch={setSearch}
      onStatusChange={setStatus}
      onSortChange={setSort}
      onMove={moveWord}
      notice={moveNotice}
      onDismissNotice={dismissNotice}
      tab={tab}
      onTabChange={setTab}
      grammarPoints={grammar?.result.ok ? grammar.result.data.points : []}
      onGrammarNotForMe={hideGrammar}
    />
  );
}

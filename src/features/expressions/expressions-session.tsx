"use client";

import { useEffect, useState } from "react";
import { AccessUnavailable } from "@/components/invite-required";
import { LoadError, LoadingState } from "@/components/load-states";
import { isUnauthorized, listWords, setWordStatus, type ApiResult } from "@/features/api/client";
import { useAccess } from "@/features/api/use-access";
import type { LearningWord, WordStatus, WordsQuery, WordsResponse } from "@/shared/contracts";
import { ExpressionsScreen, type WordMove } from "./expressions-screen";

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
  const [moveNotice, setMoveNotice] = useState<{ text: string; undo?: () => void } | null>(null);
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

  // A move that fails leaves the word where it was and says so; a move that
  // works offers one undo that puts the word back where it was.
  const moveWord = (item: LearningWord, next: WordMove["status"]) => {
    const previous = item.status as WordMove["status"];
    const id = item.expression.id;
    void setWordStatus(id, next).then((result) => {
      if (!result.ok) {
        setMoveNotice({ text: `We couldn't move “${item.expression.text}”. Try again.` });
        return;
      }
      setRetry((value) => value + 1);
      setMoveNotice({
        text: `“${item.expression.text}” ${MOVE_NOTICE[next]}`,
        undo: () => {
          setMoveNotice(null);
          void setWordStatus(id, previous).then(() => setRetry((value) => value + 1));
        },
      });
    });
  };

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
      isLoading={currentResult === null}
      search={search}
      status={status}
      sort={sort}
      onSearch={setSearch}
      onStatusChange={setStatus}
      onSortChange={setSort}
      onMove={moveWord}
      notice={moveNotice?.text ?? null}
      onUndo={moveNotice?.undo}
      onDismissNotice={() => setMoveNotice(null)}
    />
  );
}

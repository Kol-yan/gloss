"use client";

import { useEffect, useState } from "react";
import { AccessUnavailable } from "@/components/invite-required";
import { LoadError, LoadingState } from "@/components/load-states";
import { isUnauthorized, listWords, type ApiResult } from "@/features/api/client";
import { useAccess } from "@/features/api/use-access";
import type { WordStatus, WordsQuery, WordsResponse } from "@/shared/contracts";
import { ExpressionsScreen } from "./expressions-screen";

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
    />
  );
}

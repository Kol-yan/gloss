import "./zod-jitless";
import * as documentState from "@/shared/writing/editor-reducer";
import * as adviceCheck from "@/shared/writing/advice-check";
import * as checkPipeline from "@/shared/writing/check-pipeline";
import * as checkLanguages from "@/shared/writing/check-languages";
import * as largeText from "@/shared/writing/large-text";
import * as checkedText from "@/shared/writing/checked-text";
import * as uncheckedNotes from "@/shared/writing/unchecked-note";
import * as secrets from "@/shared/writing/secrets";
import * as localLint from "@/shared/writing/local-lint";
import { localParts } from "@/shared/writing/local-parts";
import * as localFixes from "@/shared/writing/local-fixes";
import * as proseSentences from "@/shared/writing/prose-sentences";
import { attributedTextChange } from "@/shared/writing/text-intent";
import * as text from "@/shared/writing/text";
import * as rail from "@/shared/suggestions/rail-state";
import * as sentenceGroups from "@/shared/suggestions/sentence-groups";
import * as suggestionViewModel from "@/shared/suggestions/view-model";
import * as suggestionBadge from "@/shared/suggestions/ui/badge";
import * as suggestionCard from "@/shared/suggestions/ui/card";
import * as suggestionCompact from "@/shared/suggestions/ui/compact";
import * as suggestionList from "@/shared/suggestions/ui/list";
import * as suggestionKinds from "@/shared/suggestions/kinds";
import * as suggestionStyles from "@/shared/suggestions/ui/styles";
import * as suggestionIcons from "@/shared/suggestions/ui/icons";
import * as suggestionCardView from "@/shared/suggestions/ui/suggestion-card";
import { localDetailsText } from "@/shared/suggestions/local-details";
import * as suggestionWindow from "@/shared/suggestions/ui/suggestion-window";
import * as suggestionBadgeFace from "@/shared/suggestions/ui/badge-face";
import * as suggestionBadgeWait from "@/shared/suggestions/badge-wait";
import * as suggestionStatusLine from "@/shared/suggestions/ui/status-line";
import * as expressions from "@/shared/suggestions/expression-matches";
import * as voices from "@/shared/writing/voice-selection";

const api = Object.freeze({
  ...documentState,
  ...adviceCheck,
  ...checkPipeline,
  ...checkLanguages,
  ...largeText,
  ...checkedText,
  ...uncheckedNotes,
  ...secrets,
  ...localLint,
  ...localFixes,
  localParts,
  ...proseSentences,
  attributedTextChange,
  ...text,
  ...rail,
  ...sentenceGroups,
  ...suggestionViewModel,
  ...suggestionBadge,
  ...suggestionCard,
  ...suggestionCompact,
  ...suggestionList,
  ...suggestionKinds,
  ...suggestionStyles,
  ...suggestionIcons,
  ...suggestionCardView,
  localDetailsText,
  ...suggestionWindow,
  ...suggestionBadgeFace,
  ...suggestionBadgeWait,
  ...suggestionStatusLine,
  ...expressions,
  ...voices,
});

const extensionGlobal = globalThis as typeof globalThis & { GlossWriting?: typeof api };
extensionGlobal.GlossWriting = api;

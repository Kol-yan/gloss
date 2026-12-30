"use client";

import { Component, type ComponentProps } from "react";
import { holdRow, rowToHold, sameRows, type Place, type Row } from "@/shared/suggestions/ui/keep-place";

type Item = Pick<Row, "id" | "key">;
type Props = Omit<ComponentProps<"div">, "ref"> & {
  /** The cards of the list, in order. */
  items: readonly Item[];
  /** Another tab is another list, and starts at its top. */
  list: string;
  /** Hands the scrolling box to the owner. */
  onBox: (box: HTMLDivElement | null) => void;
};

/** A scrolling list of suggestion cards that keeps the card under the reader's
 * eyes where it is when a card above it comes, goes or changes its height. */
export class KeepListPlace extends Component<Props> {
  private box: HTMLDivElement | null = null;

  private readonly setBox = (box: HTMLDivElement | null) => {
    this.box = box;
    this.props.onBox(box);
  };

  private cards(): Map<string, HTMLElement> {
    return new Map([...this.box?.querySelectorAll<HTMLElement>("[data-suggestion-id]") ?? []]
      .map((card) => [card.dataset.suggestionId ?? "", card]));
  }

  getSnapshotBeforeUpdate(before: Props): Place | null {
    if (!this.box || before.list !== this.props.list) return null;
    const edge = this.box.getBoundingClientRect();
    const cards = this.cards();
    const rows = before.items.flatMap(({ id, key }) => {
      const card = cards.get(id)?.getBoundingClientRect();
      return card ? [{ id, key, top: card.top - edge.top, bottom: card.bottom - edge.top }] : [];
    });
    return { rows, scrollTop: this.box.scrollTop, height: edge.height, openId: null };
  }

  componentDidUpdate(_before: Props, _state: unknown, place: Place | null): void {
    if (!this.box || !place) return;
    const hold = rowToHold(place, sameRows(place.rows, this.props.items), null);
    const card = hold && this.cards().get(hold.id);
    if (card) holdRow(this.box, card, hold.top);
  }

  render() {
    const { items: _items, list: _list, onBox: _onBox, style, ...rest } = this.props;
    void [_items, _list, _onBox];
    // Where a browser keeps the place by itself, it would do it a second time.
    return <div ref={this.setBox} style={{ ...style, overflowAnchor: "none" }} {...rest} />;
  }
}

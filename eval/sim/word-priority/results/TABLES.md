# Word priority simulation

Synthetic inputs; real session selection and progress. No provider calls.

| Scenario | Persona | Pool | Answers | New / edge / review | Active at end | Early selections | Never selected |
|---|---|---:|---:|---|---:|---:|---:|
| baseline | engineer | 24 | 240 | 9 / 199 / 32 | 10 | 78 | 5 |
| always_fail | engineer | 24 | 240 | 9 / 30 / 201 | 0 | 0 | 0 |
| always_succeed | engineer | 24 | 151 | 9 / 120 / 22 | 24 | 84 | 0 |
| baseline | marketing | 23 | 240 | 9 / 199 / 32 | 10 | 78 | 4 |
| always_fail | marketing | 23 | 240 | 9 / 28 / 203 | 0 | 0 | 0 |
| always_succeed | marketing | 23 | 145 | 9 / 115 / 21 | 23 | 81 | 0 |
| baseline | researcher | 21 | 240 | 5 / 200 / 35 | 9 | 105 | 1 |
| always_fail | researcher | 21 | 240 | 5 / 32 / 203 | 0 | 0 | 0 |
| always_succeed | researcher | 21 | 131 | 5 / 105 / 21 | 21 | 70 | 0 |
| baseline | beginner | 23 | 240 | 9 / 196 / 35 | 12 | 75 | 3 |
| always_fail | beginner | 23 | 240 | 9 / 28 / 203 | 0 | 0 | 0 |
| always_succeed | beginner | 23 | 145 | 9 / 115 / 21 | 23 | 76 | 0 |
| same_day_success | engineer | 24 | 240 | 3 / 237 / 0 | 0 | 230 | 14 |
| expanded_starter_pool | engineer | 358 | 240 | 34 / 171 / 35 | 4 | 24 | 317 |
| seed_sensitivity_20261106 | engineer | 24 | 240 | 9 / 203 / 28 | 12 | 94 | 3 |
| seed_sensitivity_20261107 | engineer | 24 | 240 | 10 / 197 / 33 | 15 | 99 | 2 |
| profile_only_control | engineer | 24 | 240 | 9 / 199 / 32 | 10 | 78 | 5 |

## engineer: all 30 sessions

| Session | First three words | New / edge / review | Total | Correct | Early |
|---:|---|---|---:|---:|---:|
| 1 | arrange; as soon as; behind schedule | 1 / 7 / 0 | 8 | 7 | 0 |
| 2 | arrange; action item; as soon as | 1 / 7 / 0 | 8 | 8 | 6 |
| 3 | arrange; action item; as soon as | 1 / 7 / 0 | 8 | 3 | 7 |
| 4 | arrange; action item; as soon as | 1 / 7 / 0 | 8 | 7 | 2 |
| 5 | deployment pipeline; arrange; action item | 1 / 7 / 0 | 8 | 7 | 5 |
| 6 | as soon as; action item; deployment pipeline | 1 / 7 / 0 | 8 | 6 | 5 |
| 7 | action item; backward compatible; as soon as | 1 / 7 / 0 | 8 | 6 | 3 |
| 8 | as soon as; action item; deployment pipeline | 1 / 7 / 0 | 8 | 7 | 3 |
| 9 | as soon as; deployment pipeline; arrange | 1 / 7 / 0 | 8 | 3 | 4 |
| 10 | as soon as; deployment pipeline; action item | 0 / 7 / 1 | 8 | 6 | 1 |
| 11 | as soon as; deployment pipeline; point out | 0 / 6 / 2 | 8 | 4 | 2 |
| 12 | as soon as; bring about; bottleneck | 0 / 7 / 1 | 8 | 7 | 1 |
| 13 | action item; as soon as; backward compatible | 0 / 8 / 0 | 8 | 5 | 3 |
| 14 | as soon as; action item; carry out | 0 / 7 / 1 | 8 | 2 | 3 |
| 15 | as soon as; action item; carry out | 0 / 7 / 1 | 8 | 6 | 2 |
| 16 | as soon as; backward compatible; bring about | 0 / 6 / 2 | 8 | 3 | 2 |
| 17 | as soon as; backward compatible; ambiguous | 0 / 6 / 2 | 8 | 4 | 1 |
| 18 | backward compatible; action item; alter | 0 / 5 / 3 | 8 | 5 | 0 |
| 19 | as soon as; backward compatible; action item | 0 / 6 / 2 | 8 | 5 | 2 |
| 20 | as soon as; backward compatible; come down with | 0 / 6 / 2 | 8 | 6 | 2 |
| 21 | as soon as; carry out; alter | 0 / 7 / 1 | 8 | 5 | 3 |
| 22 | as soon as; backward compatible; ashamed | 0 / 7 / 1 | 8 | 2 | 3 |
| 23 | as soon as; set up; ashamed | 0 / 6 / 2 | 8 | 6 | 0 |
| 24 | as soon as; bargain; bring about | 0 / 4 / 4 | 8 | 7 | 2 |
| 25 | as soon as; action item; backward compatible | 0 / 8 / 0 | 8 | 5 | 3 |
| 26 | action item; backward compatible; ashamed | 0 / 7 / 1 | 8 | 5 | 2 |
| 27 | backward compatible; action item; ambiguous | 0 / 5 / 3 | 8 | 6 | 2 |
| 28 | as soon as; action item; backward compatible | 0 / 7 / 1 | 8 | 5 | 4 |
| 29 | as soon as; backward compatible; action item | 0 / 7 / 1 | 8 | 6 | 2 |
| 30 | as soon as; bargain; carry out | 0 / 7 / 1 | 8 | 3 | 3 |

## marketing: all 30 sessions

| Session | First three words | New / edge / review | Total | Correct | Early |
|---:|---|---|---:|---:|---:|
| 1 | arrange; as soon as; behind schedule | 1 / 7 / 0 | 8 | 7 | 0 |
| 2 | arrange; action item; as soon as | 1 / 7 / 0 | 8 | 8 | 6 |
| 3 | arrange; action item; as soon as | 1 / 7 / 0 | 8 | 3 | 7 |
| 4 | arrange; action item; as soon as | 1 / 7 / 0 | 8 | 7 | 2 |
| 5 | brand awareness; arrange; action item | 1 / 7 / 0 | 8 | 7 | 5 |
| 6 | as soon as; action item; brand awareness | 1 / 7 / 0 | 8 | 6 | 5 |
| 7 | action item; conversion rate; as soon as | 1 / 7 / 0 | 8 | 6 | 3 |
| 8 | as soon as; action item; brand awareness | 1 / 7 / 0 | 8 | 7 | 3 |
| 9 | as soon as; brand awareness; arrange | 1 / 7 / 0 | 8 | 3 | 4 |
| 10 | as soon as; brand awareness; action item | 0 / 7 / 1 | 8 | 6 | 1 |
| 11 | as soon as; brand awareness; take over | 0 / 6 / 2 | 8 | 4 | 2 |
| 12 | as soon as; bring about; bottleneck | 0 / 7 / 1 | 8 | 7 | 1 |
| 13 | action item; as soon as; conversion rate | 0 / 8 / 0 | 8 | 5 | 3 |
| 14 | as soon as; action item; deal with | 0 / 7 / 1 | 8 | 2 | 3 |
| 15 | as soon as; action item; deal with | 0 / 7 / 1 | 8 | 6 | 2 |
| 16 | as soon as; conversion rate; bring about | 0 / 6 / 2 | 8 | 3 | 2 |
| 17 | as soon as; conversion rate; put on hold | 0 / 6 / 2 | 8 | 4 | 1 |
| 18 | conversion rate; action item; adjust | 0 / 5 / 3 | 8 | 5 | 0 |
| 19 | as soon as; conversion rate; action item | 0 / 6 / 2 | 8 | 5 | 2 |
| 20 | as soon as; conversion rate; come down with | 0 / 6 / 2 | 8 | 6 | 2 |
| 21 | as soon as; deal with; adjust | 0 / 7 / 1 | 8 | 5 | 3 |
| 22 | as soon as; conversion rate; alter | 0 / 7 / 1 | 8 | 2 | 3 |
| 23 | as soon as; bring up; alter | 0 / 6 / 2 | 8 | 6 | 0 |
| 24 | as soon as; ashamed; bring about | 0 / 4 / 4 | 8 | 7 | 2 |
| 25 | as soon as; action item; conversion rate | 0 / 8 / 0 | 8 | 5 | 3 |
| 26 | action item; conversion rate; alter | 0 / 7 / 1 | 8 | 5 | 2 |
| 27 | conversion rate; action item; ambiguous | 0 / 5 / 3 | 8 | 6 | 2 |
| 28 | as soon as; action item; conversion rate | 0 / 7 / 1 | 8 | 5 | 4 |
| 29 | as soon as; conversion rate; action item | 0 / 7 / 1 | 8 | 6 | 2 |
| 30 | as soon as; ashamed; deal with | 0 / 7 / 1 | 8 | 3 | 3 |

## researcher: all 30 sessions

| Session | First three words | New / edge / review | Total | Correct | Early |
|---:|---|---|---:|---:|---:|
| 1 | as soon as; in general; carry out | 1 / 7 / 0 | 8 | 7 | 0 |
| 2 | as soon as; causal inference; bottleneck | 1 / 7 / 0 | 8 | 8 | 6 |
| 3 | as soon as; causal inference; replication study | 1 / 7 / 0 | 8 | 3 | 7 |
| 4 | as soon as; causal inference; replication study | 1 / 7 / 0 | 8 | 7 | 1 |
| 5 | as soon as; causal inference; replication study | 1 / 6 / 1 | 8 | 6 | 5 |
| 6 | as soon as; causal inference; replication study | 0 / 7 / 1 | 8 | 6 | 4 |
| 7 | causal inference; as soon as; replication study | 0 / 8 / 0 | 8 | 6 | 5 |
| 8 | replication study; as soon as; causal inference | 0 / 8 / 0 | 8 | 7 | 5 |
| 9 | as soon as; carry out; causal inference | 0 / 8 / 0 | 8 | 3 | 5 |
| 10 | as soon as; causal inference; replication study | 0 / 7 / 1 | 8 | 5 | 1 |
| 11 | as soon as; bottleneck; causal inference | 0 / 6 / 2 | 8 | 4 | 4 |
| 12 | as soon as; carry out; bring about | 0 / 7 / 1 | 8 | 7 | 1 |
| 13 | replication study; go over; carry out | 0 / 8 / 0 | 8 | 5 | 3 |
| 14 | replication study; carry out; convert | 0 / 7 / 1 | 8 | 1 | 4 |
| 15 | replication study; carry out; take into account | 0 / 6 / 2 | 8 | 7 | 1 |
| 16 | replication study; go over; carry out | 0 / 7 / 1 | 8 | 4 | 7 |
| 17 | replication study; carry out; convert | 0 / 8 / 0 | 8 | 4 | 4 |
| 18 | go over; convert; take advantage of | 0 / 5 / 3 | 8 | 5 | 3 |
| 19 | replication study; go over; convert | 0 / 6 / 2 | 8 | 5 | 4 |
| 20 | replication study; carry out; go over | 0 / 6 / 2 | 8 | 5 | 4 |
| 21 | replication study; go over; carry out | 0 / 7 / 1 | 8 | 5 | 4 |
| 22 | replication study; go over; carry out | 0 / 7 / 1 | 8 | 2 | 4 |
| 23 | replication study; go over; carry out | 0 / 6 / 2 | 8 | 6 | 1 |
| 24 | replication study; go over; carry out | 0 / 6 / 2 | 8 | 6 | 4 |
| 25 | replication study; go over; in the long run | 0 / 6 / 2 | 8 | 4 | 4 |
| 26 | go over; cut corners; take advantage of | 0 / 4 / 4 | 8 | 7 | 1 |
| 27 | replication study; convert; go over | 0 / 6 / 2 | 8 | 6 | 3 |
| 28 | replication study; convert; go over | 0 / 7 / 1 | 8 | 6 | 3 |
| 29 | replication study; go over; convert | 0 / 7 / 1 | 8 | 5 | 3 |
| 30 | replication study; convert; cut corners | 0 / 6 / 2 | 8 | 3 | 4 |

## beginner: all 30 sessions

| Session | First three words | New / edge / review | Total | Correct | Early |
|---:|---|---|---:|---:|---:|
| 1 | arrive; all right; on time | 1 / 7 / 0 | 8 | 7 | 0 |
| 2 | arrive; all right; action item | 1 / 7 / 0 | 8 | 8 | 6 |
| 3 | arrive; all right; action item | 1 / 7 / 0 | 8 | 4 | 7 |
| 4 | arrive; all right; action item | 1 / 7 / 0 | 8 | 7 | 2 |
| 5 | arrive; all right; behind schedule | 1 / 6 / 1 | 8 | 6 | 5 |
| 6 | arrive; behind schedule; all right | 1 / 6 / 1 | 8 | 6 | 3 |
| 7 | behind schedule; arrive; at first | 1 / 6 / 1 | 8 | 6 | 3 |
| 8 | arrive; all right; behind schedule | 1 / 7 / 0 | 8 | 7 | 3 |
| 9 | arrive; action item; accept | 1 / 7 / 0 | 8 | 4 | 3 |
| 10 | arrive; at home; as soon as | 0 / 6 / 2 | 8 | 6 | 1 |
| 11 | at first; arrive; boarding pass | 0 / 7 / 1 | 8 | 5 | 3 |
| 12 | at home; at first; behind schedule | 0 / 7 / 1 | 8 | 7 | 1 |
| 13 | action item; at the moment; as soon as | 0 / 8 / 0 | 8 | 4 | 3 |
| 14 | action item; at home; at first | 0 / 7 / 1 | 8 | 1 | 1 |
| 15 | action item; boarding pass; arrange | 0 / 5 / 3 | 8 | 6 | 0 |
| 16 | action item; accept; ashamed | 0 / 7 / 1 | 8 | 3 | 2 |
| 17 | action item; at first; avoid | 0 / 7 / 1 | 8 | 4 | 1 |
| 18 | boarding pass; alter; at the moment | 0 / 5 / 3 | 8 | 5 | 2 |
| 19 | action item; boarding pass; ashamed | 0 / 5 / 3 | 8 | 6 | 1 |
| 20 | action item; at home; accept | 0 / 7 / 1 | 8 | 7 | 2 |
| 21 | action item; avoid; as soon as | 0 / 8 / 0 | 8 | 5 | 5 |
| 22 | action item; accept; at the moment | 0 / 7 / 1 | 8 | 2 | 3 |
| 23 | action item; avoid; alter | 0 / 6 / 2 | 8 | 6 | 2 |
| 24 | action item; grocery list; at home | 0 / 6 / 2 | 8 | 6 | 2 |
| 25 | action item; allow; adjust | 0 / 6 / 2 | 8 | 4 | 2 |
| 26 | avoid; at the moment; as soon as | 0 / 4 / 4 | 8 | 7 | 1 |
| 27 | action item; allow; accept | 0 / 8 / 0 | 8 | 6 | 3 |
| 28 | action item; accept; grocery list | 0 / 8 / 0 | 8 | 5 | 3 |
| 29 | action item; at the moment; accept | 0 / 7 / 1 | 8 | 5 | 2 |
| 30 | action item; accept; bargain | 0 / 5 / 3 | 8 | 3 | 3 |

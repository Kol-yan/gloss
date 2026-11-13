# Word priority simulation

Synthetic inputs; real session selection and progress. No provider calls.

| Scenario | Persona | Pool initial / final | Answers | New / edge / review | Active / final eligible (initial cohort) | Early selections | Unselected initial / never selected final |
|---|---|---:|---:|---|---:|---:|---:|
| baseline | engineer | 24 / 52 | 240 | 30 / 180 / 30 | 0/52 (0/24) | 0 | 5 / 9 |
| always_fail | engineer | 24 / 24 | 240 | 9 / 30 / 201 | 0/24 (0/24) | 0 | 0 / 0 |
| always_succeed | engineer | 24 / 68 | 228 | 46 / 182 / 0 | 0/68 (0/24) | 0 | 5 / 7 |
| baseline | marketing | 23 / 51 | 240 | 30 / 183 / 27 | 0/51 (0/23) | 0 | 6 / 9 |
| always_fail | marketing | 23 / 23 | 240 | 9 / 28 / 203 | 0/23 (0/23) | 0 | 0 / 0 |
| always_succeed | marketing | 23 / 65 | 222 | 44 / 178 / 0 | 0/65 (0/23) | 0 | 5 / 7 |
| baseline | researcher | 24 / 53 | 240 | 30 / 180 / 30 | 0/53 (0/24) | 0 | 3 / 7 |
| always_fail | researcher | 24 / 24 | 240 | 8 / 32 / 200 | 0/24 (0/24) | 0 | 0 / 0 |
| always_succeed | researcher | 24 / 67 | 228 | 44 / 184 / 0 | 0/67 (0/24) | 0 | 3 / 7 |
| baseline | beginner | 23 / 50 | 240 | 30 / 178 / 32 | 0/50 (0/23) | 0 | 4 / 7 |
| always_fail | beginner | 23 / 23 | 240 | 9 / 28 / 203 | 0/23 (0/23) | 0 | 0 / 0 |
| always_succeed | beginner | 23 / 65 | 222 | 44 / 178 / 0 | 0/65 (0/23) | 0 | 3 / 7 |
| same_day_success | engineer | 24 / 26 | 18 | 3 / 15 / 0 | 0/26 (0/24) | 0 | 7 / 8 |
| replenishment_diagnostic | engineer | 16 / 49 | 240 | 34 / 177 / 29 | 0/49 (0/16) | 0 | 4 / 6 |
| seed_sensitivity_20261106 | engineer | 24 / 49 | 240 | 30 / 175 / 35 | 0/49 (0/24) | 0 | 6 / 7 |
| seed_sensitivity_20261107 | engineer | 24 / 51 | 240 | 30 / 188 / 22 | 0/51 (0/24) | 0 | 4 / 7 |
| dictation | engineer | 24 / 67 | 229 | 44 / 184 / 1 | 1/67 (1/24) | 0 | 5 / 7 |
| profile_only_control | engineer | 24 / 52 | 240 | 30 / 180 / 30 | 0/52 (0/24) | 0 | 5 / 9 |

## engineer: all 30 sessions

| Session | First three words | New / edge / review | Total | Correct | Early |
|---:|---|---|---:|---:|---:|
| 1 | set up; carry out; point out | 1 / 7 / 0 | 8 | 7 | 0 |
| 2 | set up; carry out; point out | 1 / 7 / 0 | 8 | 8 | 0 |
| 3 | keep track of; backward compatible; as soon as | 1 / 7 / 0 | 8 | 5 | 0 |
| 4 | backward compatible; on time; arrange | 1 / 7 / 0 | 8 | 7 | 0 |
| 5 | set up; carry out; point out | 1 / 7 / 0 | 8 | 6 | 0 |
| 6 | set up; backward compatible; up to date | 1 / 7 / 0 | 8 | 7 | 0 |
| 7 | set up; keep track of; up to date | 1 / 7 / 0 | 8 | 6 | 0 |
| 8 | keep track of; a bit; come back | 1 / 7 / 0 | 8 | 7 | 0 |
| 9 | set up; up to date; backward compatible | 1 / 7 / 0 | 8 | 4 | 0 |
| 10 | set up; look for; get up | 1 / 5 / 2 | 8 | 5 | 0 |
| 11 | set up; keep track of; look for | 1 / 5 / 2 | 8 | 5 | 0 |
| 12 | carry out; point out; get the hang of | 1 / 5 / 2 | 8 | 6 | 0 |
| 13 | set up; point out; up to date | 1 / 7 / 0 | 8 | 7 | 0 |
| 14 | set up; on time; look for | 1 / 6 / 1 | 8 | 1 | 0 |
| 15 | set up; look for; put on | 1 / 6 / 1 | 8 | 7 | 0 |
| 16 | up to date; backward compatible; go out | 1 / 6 / 1 | 8 | 2 | 0 |
| 17 | set up; up to date; backward compatible | 1 / 5 / 2 | 8 | 4 | 0 |
| 18 | set up; keep track of; backward compatible | 1 / 5 / 2 | 8 | 5 | 0 |
| 19 | set up; keep track of; get up | 1 / 5 / 2 | 8 | 5 | 0 |
| 20 | keep track of; turn on; pick up | 1 / 5 / 2 | 8 | 7 | 0 |
| 21 | set up; point out; up to date | 1 / 6 / 1 | 8 | 5 | 0 |
| 22 | set up; backward compatible; turn off | 1 / 5 / 2 | 8 | 2 | 0 |
| 23 | set up; keep track of; listen to | 1 / 5 / 2 | 8 | 6 | 0 |
| 24 | point out; up to date; turn off | 1 / 5 / 2 | 8 | 6 | 0 |
| 25 | set up; point out; up to date | 1 / 5 / 2 | 8 | 5 | 0 |
| 26 | set up; carry out; point out | 1 / 5 / 2 | 8 | 6 | 0 |
| 27 | carry out; set up; deployment pipeline | 1 / 6 / 1 | 8 | 6 | 0 |
| 28 | carry out; look at; right now | 1 / 7 / 0 | 8 | 6 | 0 |
| 29 | point out; backward compatible; up to date | 1 / 6 / 1 | 8 | 6 | 0 |
| 30 | set up; backward compatible; keep track of | 1 / 7 / 0 | 8 | 4 | 0 |

## marketing: all 30 sessions

| Session | First three words | New / edge / review | Total | Correct | Early |
|---:|---|---|---:|---:|---:|
| 1 | bring up; deal with; take over | 1 / 7 / 0 | 8 | 7 | 0 |
| 2 | bring up; deal with; take over | 1 / 7 / 0 | 8 | 8 | 0 |
| 3 | stand for; brand awareness; as soon as | 1 / 7 / 0 | 8 | 5 | 0 |
| 4 | brand awareness; on time; arrange | 1 / 7 / 0 | 8 | 7 | 0 |
| 5 | bring up; deal with; take over | 1 / 7 / 0 | 8 | 6 | 0 |
| 6 | bring up; put on hold; brand awareness | 1 / 7 / 0 | 8 | 6 | 0 |
| 7 | bring up; stand for; on time | 1 / 6 / 1 | 8 | 6 | 0 |
| 8 | stand for; on time; a bit | 1 / 7 / 0 | 8 | 8 | 0 |
| 9 | bring up; put on hold; brand awareness | 1 / 7 / 0 | 8 | 4 | 0 |
| 10 | bring up; put on hold; get up | 1 / 6 / 1 | 8 | 7 | 0 |
| 11 | bring up; put on hold; stand for | 1 / 6 / 1 | 8 | 4 | 0 |
| 12 | deal with; take over; conversion rate | 1 / 5 / 2 | 8 | 6 | 0 |
| 13 | bring up; take over; put on | 1 / 7 / 0 | 8 | 7 | 0 |
| 14 | bring up; put on hold; come back | 1 / 6 / 1 | 8 | 1 | 0 |
| 15 | bring up; go out; turn on | 1 / 6 / 1 | 8 | 7 | 0 |
| 16 | brand awareness; come back; a bit | 1 / 6 / 1 | 8 | 4 | 0 |
| 17 | bring up; brand awareness; put on | 1 / 5 / 2 | 8 | 4 | 0 |
| 18 | bring up; stand for; turn off | 1 / 5 / 2 | 8 | 5 | 0 |
| 19 | bring up; stand for; get up | 1 / 6 / 1 | 8 | 5 | 0 |
| 20 | stand for; go out; pick up | 1 / 5 / 2 | 8 | 7 | 0 |
| 21 | bring up; take over; put on hold | 1 / 5 / 2 | 8 | 5 | 0 |
| 22 | bring up; turn off; come in | 1 / 6 / 1 | 8 | 2 | 0 |
| 23 | bring up; stand for; write down | 1 / 5 / 2 | 8 | 6 | 0 |
| 24 | take over; brand awareness; turn off | 1 / 5 / 2 | 8 | 6 | 0 |
| 25 | bring up; take over; brand awareness | 1 / 5 / 2 | 8 | 5 | 0 |
| 26 | bring up; deal with; take over | 1 / 6 / 1 | 8 | 6 | 0 |
| 27 | deal with; bring up; right now | 1 / 6 / 1 | 8 | 6 | 0 |
| 28 | deal with; at home; turn off | 1 / 7 / 0 | 8 | 6 | 0 |
| 29 | take over; brand awareness; look at | 1 / 6 / 1 | 8 | 6 | 0 |
| 30 | bring up; brand awareness; stand for | 1 / 7 / 0 | 8 | 4 | 0 |

## researcher: all 30 sessions

| Session | First three words | New / edge / review | Total | Correct | Early |
|---:|---|---|---:|---:|---:|
| 1 | in general; carry out; point out | 1 / 7 / 0 | 8 | 7 | 0 |
| 2 | in general; carry out; point out | 1 / 7 / 0 | 8 | 8 | 0 |
| 3 | take advantage of; replication study; as soon as | 1 / 7 / 0 | 8 | 5 | 0 |
| 4 | replication study; on time; bring about | 1 / 7 / 0 | 8 | 7 | 0 |
| 5 | in general; carry out; point out | 1 / 7 / 0 | 8 | 6 | 0 |
| 6 | in general; replication study; take into account | 1 / 7 / 0 | 8 | 7 | 0 |
| 7 | in general; take advantage of; take into account | 1 / 7 / 0 | 8 | 6 | 0 |
| 8 | take advantage of; a bit; come back | 1 / 7 / 0 | 8 | 8 | 0 |
| 9 | in general; take into account; replication study | 1 / 7 / 0 | 8 | 3 | 0 |
| 10 | in general; look for; get up | 1 / 5 / 2 | 8 | 5 | 0 |
| 11 | in general; take advantage of; look for | 1 / 5 / 2 | 8 | 5 | 0 |
| 12 | carry out; point out; in the long run | 1 / 5 / 2 | 8 | 6 | 0 |
| 13 | in general; point out; take into account | 1 / 7 / 0 | 8 | 7 | 0 |
| 14 | in general; take off; on time | 1 / 6 / 1 | 8 | 1 | 0 |
| 15 | in general; pick up; on time | 1 / 6 / 1 | 8 | 6 | 0 |
| 16 | take into account; replication study; go out | 1 / 4 / 3 | 8 | 2 | 0 |
| 17 | in general; take into account; replication study | 1 / 5 / 2 | 8 | 4 | 0 |
| 18 | in general; take advantage of; replication study | 1 / 5 / 2 | 8 | 5 | 0 |
| 19 | in general; take advantage of; put on | 1 / 5 / 2 | 8 | 6 | 0 |
| 20 | take advantage of; take off; listen to | 1 / 5 / 2 | 8 | 7 | 0 |
| 21 | in general; point out; take into account | 1 / 6 / 1 | 8 | 5 | 0 |
| 22 | in general; replication study; right now | 1 / 6 / 1 | 8 | 2 | 0 |
| 23 | in general; take advantage of; come back | 1 / 5 / 2 | 8 | 6 | 0 |
| 24 | point out; take into account; look at | 1 / 6 / 1 | 8 | 6 | 0 |
| 25 | in general; point out; take into account | 1 / 5 / 2 | 8 | 5 | 0 |
| 26 | in general; carry out; point out | 1 / 5 / 2 | 8 | 6 | 0 |
| 27 | carry out; in general; causal inference | 1 / 6 / 1 | 8 | 6 | 0 |
| 28 | carry out; come back; turn on | 1 / 7 / 0 | 8 | 5 | 0 |
| 29 | point out; replication study; take into account | 1 / 6 / 1 | 8 | 6 | 0 |
| 30 | in general; replication study; take advantage of | 1 / 7 / 0 | 8 | 3 | 0 |

## beginner: all 30 sessions

| Session | First three words | New / edge / review | Total | Correct | Early |
|---:|---|---|---:|---:|---:|
| 1 | on time; right now; at home | 1 / 7 / 0 | 8 | 7 | 0 |
| 2 | on time; right now; at home | 1 / 7 / 0 | 8 | 8 | 0 |
| 3 | get along with; grocery list; all right | 1 / 7 / 0 | 8 | 5 | 0 |
| 4 | grocery list; all right; look for | 1 / 7 / 0 | 8 | 7 | 0 |
| 5 | on time; right now; at home | 1 / 7 / 0 | 8 | 6 | 0 |
| 6 | on time; grocery list; in advance | 1 / 7 / 0 | 8 | 7 | 0 |
| 7 | on time; get along with; in advance | 1 / 7 / 0 | 8 | 7 | 0 |
| 8 | get along with; get up; put on | 1 / 7 / 0 | 8 | 8 | 0 |
| 9 | on time; in advance; grocery list | 1 / 7 / 0 | 8 | 4 | 0 |
| 10 | on time; come back; go out | 1 / 5 / 2 | 8 | 6 | 0 |
| 11 | on time; get along with; come back | 1 / 5 / 2 | 8 | 5 | 0 |
| 12 | right now; at home; get rid of | 1 / 5 / 2 | 8 | 6 | 0 |
| 13 | on time; at home; in advance | 1 / 7 / 0 | 8 | 6 | 0 |
| 14 | on time; arrive; all right | 1 / 6 / 1 | 8 | 1 | 0 |
| 15 | on time; turn on; pick up | 1 / 6 / 1 | 8 | 7 | 0 |
| 16 | in advance; grocery list; take off | 1 / 5 / 2 | 8 | 2 | 0 |
| 17 | on time; in advance; grocery list | 1 / 5 / 2 | 8 | 4 | 0 |
| 18 | on time; get along with; grocery list | 1 / 5 / 2 | 8 | 5 | 0 |
| 19 | on time; get along with; look at | 1 / 5 / 2 | 8 | 6 | 0 |
| 20 | get along with; listen to; put on | 1 / 5 / 2 | 8 | 6 | 0 |
| 21 | on time; at home; in advance | 1 / 6 / 1 | 8 | 4 | 0 |
| 22 | on time; grocery list; get up | 1 / 6 / 1 | 8 | 2 | 0 |
| 23 | on time; get along with; put on | 1 / 5 / 2 | 8 | 6 | 0 |
| 24 | at home; in advance; next week | 1 / 6 / 1 | 8 | 6 | 0 |
| 25 | on time; at home; in advance | 1 / 5 / 2 | 8 | 5 | 0 |
| 26 | on time; right now; at home | 1 / 5 / 2 | 8 | 6 | 0 |
| 27 | right now; on time; boarding pass | 1 / 6 / 1 | 8 | 7 | 0 |
| 28 | right now; last year; put on | 1 / 6 / 1 | 8 | 5 | 0 |
| 29 | at home; grocery list; in advance | 1 / 5 / 2 | 8 | 6 | 0 |
| 30 | on time; grocery list; get along with | 1 / 6 / 1 | 8 | 3 | 0 |

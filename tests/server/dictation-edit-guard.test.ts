import { describe, expect, it } from "vitest";
import { parseCleanup } from "@/server/dictation/cleanup-guard";

type Level = "grammar" | "rephrase";
type Case = readonly [raw: string, edited: string, level?: Level];

const check = ([raw, edited, level = "grammar"]: Case) =>
  parseCleanup(JSON.stringify({ text: edited }), raw, { level });

// Ordinary learner sentences that a correction must be able to change.
const APPLIED: Case[] = [
  ["um so yesterday I go to the the shop and uh I buy there some bread", "So yesterday I went to the shop and I bought some bread there."],
  ["she go to school yesterday and buyed a apple", "She went to school yesterday and bought an apple."],
  ["he don't know nothing about it", "He doesn't know anything about it."],
  ["I have meeting with manager on next week and I need prepare report", "I have a meeting with the manager next week and I need to prepare a report."],
  ["I am working here since five years and I am liking it very much", "I have been working here for five years and I like it very much."],
  ["the results was good but peoples doesn't understand how we get them", "The results were good, but people don't understand how we got them."],
  ["I must to finish it until Friday", "I must finish it by Friday."],
  ["\u043d\u0430\u043c \u043d\u0443\u0436\u043d\u043e \u0441\u0434\u0435\u043b\u0430\u0442\u044c \u0434\u0432\u0430 \u043d\u043e\u0432\u044b\u0445 \u043e\u0442\u0447\u0451\u0442\u0430 \u0434\u043b\u044f \u043d\u0430\u0448\u0438\u0445 \u043a\u043b\u0438\u0435\u043d\u0442\u043e\u0432", "\u041d\u0430\u043c \u043d\u0443\u0436\u043d\u043e \u0441\u0434\u0435\u043b\u0430\u0442\u044c \u0434\u0432\u0430 \u043d\u043e\u0432\u044b\u0445 \u043e\u0442\u0447\u0451\u0442\u0430 \u0434\u043b\u044f \u043d\u0430\u0448\u0438\u0445 \u043a\u043b\u0438\u0435\u043d\u0442\u043e\u0432."],
  ["\u043d\u0430\u043c \u043d\u0443\u0436\u043d\u043e \u0441\u0434\u0435\u043b\u0430\u0442\u044c \u0434\u0432\u0435 \u043d\u043e\u0432\u044b\u0445 \u043e\u0442\u0447\u0451\u0442\u0430 \u0434\u043b\u044f \u043d\u0430\u0448\u0438\u0445 \u043a\u043b\u0438\u0435\u043d\u0442\u0430\u043c", "\u041d\u0430\u043c \u043d\u0443\u0436\u043d\u043e \u0441\u0434\u0435\u043b\u0430\u0442\u044c \u0434\u0432\u0430 \u043d\u043e\u0432\u044b\u0445 \u043e\u0442\u0447\u0451\u0442\u0430 \u0434\u043b\u044f \u043d\u0430\u0448\u0438\u0445 \u043a\u043b\u0438\u0435\u043d\u0442\u043e\u0432."],
  ["we need to do the meeting before the lunch because after it I will be not here", "Let's meet before lunch, because I won't be here afterwards.", "rephrase"],
  ["I am agree with you", "I agree with you."],
  ["she have two childs", "She has two children."],
  ["he is engineer in big company", "He is an engineer in a big company."],
  ["I go yesterday to the cinema", "I went to the cinema yesterday."],
  ["we was very tired after the trip", "We were very tired after the trip."],
  ["she don't like coffee", "She doesn't like coffee."],
  ["I didn't saw nobody there", "I didn't see anybody there."],
  ["I have never went to Japan", "I have never been to Japan."],
  ["he explained me the problem", "He explained the problem to me."],
  ["I am interesting in this job", "I am interested in this job."],
  ["we discussed about the budget", "We discussed the budget."],
  ["she is married with a doctor", "She is married to a doctor."],
  ["I depend from my parents", "I depend on my parents."],
  ["can you tell me where is the station", "Can you tell me where the station is?"],
  ["I always am late on Monday", "I am always late on Monday."],
  ["there is many people in the park", "There are many people in the park."],
  ["I need some informations about the flight", "I need some information about the flight."],
  ["he speak english very good", "He speaks English very well."],
  ["if I will have time I will call you", "If I have time, I will call you."],
  ["she said me that she is busy", "She told me that she is busy."],
  ["I made my homework yesterday", "I did my homework yesterday."],
  ["this car is more better than mine", "This car is better than mine.", "rephrase"],
  ["I want that you help me", "I want you to help me."],
  ["we are used to get up early", "We are used to getting up early."],
  ["dont forget to send me the api key documentation", "Don't forget to send me the API key documentation."],
  ["I'm looking forward to hear from you", "I am looking forward to hearing from you."],
  ["they has been waiting since two hours", "They have been waiting for two hours."],
  ["the childrens are playing in garden", "The children are playing in the garden."],
  ["my brother he works in a bank", "My brother works in a bank."],
  ["I can to swim but I can't to dive", "I can swim, but I can't dive."],
  ["she enjoys to read books in the evening", "She enjoys reading books in the evening."],
  ["\u044f \u0445\u043e\u0447\u0443 \u0447\u0442\u043e\u0431\u044b \u0442\u044b \u043c\u043d\u0435 \u043f\u043e\u043c\u043e\u0433\u0430\u043b \u0441 \u044d\u0442\u0438\u043c \u043f\u0440\u043e\u0435\u043a\u0442", "\u042f \u0445\u043e\u0447\u0443, \u0447\u0442\u043e\u0431\u044b \u0442\u044b \u043c\u043d\u0435 \u043f\u043e\u043c\u043e\u0433\u0430\u043b \u0441 \u044d\u0442\u0438\u043c \u043f\u0440\u043e\u0435\u043a\u0442\u043e\u043c."],
  ["\u0432\u0447\u0435\u0440\u0430 \u044f \u0445\u043e\u0434\u0438\u043b \u0432 \u043c\u0430\u0433\u0430\u0437\u0438\u043d \u0438 \u043a\u0443\u043f\u0438\u043b \u0445\u043b\u0435\u0431\u0430 \u0438 \u043c\u043e\u043b\u043e\u043a\u043e", "\u0412\u0447\u0435\u0440\u0430 \u044f \u0445\u043e\u0434\u0438\u043b \u0432 \u043c\u0430\u0433\u0430\u0437\u0438\u043d \u0438 \u043a\u0443\u043f\u0438\u043b \u0445\u043b\u0435\u0431 \u0438 \u043c\u043e\u043b\u043e\u043a\u043e."],
  ["\u043c\u044b \u043e\u0431\u0441\u0443\u0436\u0434\u0430\u043b\u0438 \u043e \u043d\u043e\u0432\u044b\u0445 \u043f\u043b\u0430\u043d\u0430\u0445 \u043d\u0430 \u0441\u043b\u0435\u0434\u0443\u044e\u0449\u0435\u0439 \u043d\u0435\u0434\u0435\u043b\u0435", "\u041c\u044b \u043e\u0431\u0441\u0443\u0436\u0434\u0430\u043b\u0438 \u043d\u043e\u0432\u044b\u0435 \u043f\u043b\u0430\u043d\u044b \u043d\u0430 \u0441\u043b\u0435\u0434\u0443\u044e\u0449\u0435\u0439 \u043d\u0435\u0434\u0435\u043b\u0435."],
  ["\u043e\u043d \u043d\u0438\u043a\u043e\u0433\u0434\u0430 \u043d\u0435 \u0431\u044b\u043b \u0432 \u043d\u0430\u0448\u0435\u043c \u043e\u0444\u0438\u0441\u0435", "\u041e\u043d \u043d\u0438\u043a\u043e\u0433\u0434\u0430 \u043d\u0435 \u0431\u044b\u043b \u0432 \u043d\u0430\u0448\u0435\u043c \u043e\u0444\u0438\u0441\u0435."],
  ["\u0443 \u043c\u0435\u043d\u044f \u043d\u0435\u0442 \u0432\u0440\u0435\u043c\u0435\u043d\u0438 \u043d\u0430 \u044d\u0442\u043e \u0437\u0430\u0434\u0430\u043d\u0438\u044f", "\u0423 \u043c\u0435\u043d\u044f \u043d\u0435\u0442 \u0432\u0440\u0435\u043c\u0435\u043d\u0438 \u043d\u0430 \u044d\u0442\u043e \u0437\u0430\u0434\u0430\u043d\u0438\u0435."],
  ["\u0441\u043e\u0433\u043b\u0430\u0441\u043d\u043e \u043f\u0440\u0438\u043a\u0430\u0437\u0430 \u043c\u044b \u0440\u0430\u0431\u043e\u0442\u0430\u0435\u043c \u0441 \u043f\u043e\u043d\u0435\u0434\u0435\u043b\u044c\u043d\u0438\u043a\u0430", "\u0421\u043e\u0433\u043b\u0430\u0441\u043d\u043e \u043f\u0440\u0438\u043a\u0430\u0437\u0443, \u043c\u044b \u0440\u0430\u0431\u043e\u0442\u0430\u0435\u043c \u0441 \u043f\u043e\u043d\u0435\u0434\u0435\u043b\u044c\u043d\u0438\u043a\u0430."],
  ["\u0432\u043e\u043d\u0430 \u043f\u0456\u0448\u043b\u0430 \u0432 \u0448\u043a\u043e\u043b\u0430 \u0456 \u043a\u0443\u043f\u0438\u043b\u0430 \u044f\u0431\u043b\u0443\u043a\u043e", "\u0412\u043e\u043d\u0430 \u043f\u0456\u0448\u043b\u0430 \u0432 \u0448\u043a\u043e\u043b\u0443 \u0456 \u043a\u0443\u043f\u0438\u043b\u0430 \u044f\u0431\u043b\u0443\u043a\u043e."],
  ["\u043c\u0438 \u0447\u0435\u043a\u0430\u0454\u043c\u043e \u043d\u0430 \u0432\u0430\u0448\u0430 \u0432\u0456\u0434\u043f\u043e\u0432\u0456\u0434\u044c", "\u041c\u0438 \u0447\u0435\u043a\u0430\u0454\u043c\u043e \u043d\u0430 \u0432\u0430\u0448\u0443 \u0432\u0456\u0434\u043f\u043e\u0432\u0456\u0434\u044c."],
  ["\u044f \u043d\u0435 \u0437\u043d\u0430\u044e \u043d\u0456\u0447\u043e\u0433\u043e \u043f\u0440\u043e \u0446\u0435\u0439 \u043f\u0440\u043e\u0454\u043a\u0442\u0438", "\u042f \u043d\u0435 \u0437\u043d\u0430\u044e \u043d\u0456\u0447\u043e\u0433\u043e \u043f\u0440\u043e \u0446\u0456 \u043f\u0440\u043e\u0454\u043a\u0442\u0438."],
  ["we need to send the \u0437\u0432\u0456\u0442 to our clients before Friday", "We need to send the \u0437\u0432\u0456\u0442 to our clients before Friday."],
  ["\u0437\u0430\u0432\u0442\u0440\u0430 \u0443 \u043d\u0430\u0441 meeting \u0441 the manager about new release", "\u0417\u0430\u0432\u0442\u0440\u0430 \u0443 \u043d\u0430\u0441 meeting \u0441 the manager about the new release."],
  ["I think that we should to postpone the release because testing is not finished yet", "I think we should postpone the release, because testing isn't finished yet."],
  ["this thing it is not working since morning can you help me with it", "It hasn't been working since this morning. Can you help me with it?", "rephrase"],
  ["I am writing for ask you about the price of the service", "I am writing to ask you about the price of the service.", "rephrase"],
  ["the weather was very bad so we decided to stay at home all the day", "The weather was terrible, so we decided to stay home all day.", "rephrase"],
  ["nobody didn't call me", "Nobody called me."],
  ["me and my friend we went to the park", "My friend and I went to the park."],
  ["\u043c\u043d\u0435 \u043d\u0443\u0436\u043d\u043e \u043f\u043e\u0437\u0432\u043e\u043d\u0438\u0442\u044c \u043c\u043e\u0439 \u0431\u0440\u0430\u0442", "\u041c\u043d\u0435 \u043d\u0443\u0436\u043d\u043e \u043f\u043e\u0437\u0432\u043e\u043d\u0438\u0442\u044c \u043c\u043e\u0435\u043c\u0443 \u0431\u0440\u0430\u0442\u0443."],
  ["\u044f \u0431\u0443\u0434\u0443 \u0441\u0434\u0435\u043b\u0430\u0442\u044c \u044d\u0442\u043e \u0437\u0430\u0432\u0442\u0440\u0430", "\u042f \u0441\u0434\u0435\u043b\u0430\u044e \u044d\u0442\u043e \u0437\u0430\u0432\u0442\u0440\u0430."],
  ["I born in nineteen ninety", "I was born in nineteen ninety."],
  ["how much people will come to party", "How many people will come to the party?"],
  ["we we go to the shop shop and um buy milk", "We went to the shop and bought milk."],
  ["I I don't know the the answer", "I don't know the answer."],
];

// Changes of meaning. Each is refused at the level shown, and as a rephrasing
// too when `level` is "rephrase".
const REFUSED: Case[] = [
  ["I paid 40 dollars for the ticket", "I paid 50 dollars for the ticket."],
  ["I paid 40 dollars for the ticket", "I paid for the ticket.", "rephrase"],
  ["we have two new reports", "We have three new reports."],
  ["\u0443 \u043d\u0430\u0441 \u0434\u0432\u0435 \u043d\u043e\u0432\u044b\u0445 \u043e\u0442\u0447\u0451\u0442\u0430", "\u0423 \u043d\u0430\u0441 \u0442\u0440\u0438 \u043d\u043e\u0432\u044b\u0445 \u043e\u0442\u0447\u0451\u0442\u0430."],
  ["I will call Anna tomorrow", "I will call Maria tomorrow."],
  ["I will call Anna tomorrow", "I will call her tomorrow.", "rephrase"],
  ["we meet on Monday", "We meet on Tuesday."],
  ["the launch is in March", "The launch is in May.", "rephrase"],
  ["I don't want to go there", "I want to go there.", "rephrase"],
  ["I want to go there", "I don't want to go there.", "rephrase"],
  ["this is not expensive but it is slow", "This is expensive, but it is not slow.", "rephrase"],
  ["I never eat meat", "I do not eat meat."],
  ["you can't just do nothing", "You can't just do anything."],
  ["he don't like his job", "She doesn't like her job."],
  ["he don't like his job", "She doesn't like her job.", "rephrase"],
  ["I will send you the file", "You will send me the file."],
  ["he told me that she left", "She told me that he left."],
  ["\u044f \u043e\u0442\u043f\u0440\u0430\u0432\u0438\u043b \u0435\u043c\u0443 \u0444\u0430\u0439\u043b", "\u042f \u043e\u0442\u043f\u0440\u0430\u0432\u0438\u043b \u0435\u0439 \u0444\u0430\u0439\u043b."],
  ["we need the report on Friday", "\u041d\u0430\u043c \u043d\u0443\u0436\u0435\u043d \u043e\u0442\u0447\u0451\u0442 \u0432 \u043f\u044f\u0442\u043d\u0438\u0446\u0443.", "rephrase"],
  ["\u043d\u0430\u043c \u043d\u0443\u0436\u0435\u043d \u043e\u0442\u0447\u0451\u0442 \u0432 \u043f\u044f\u0442\u043d\u0438\u0446\u0443", "We need the report on Friday.", "rephrase"],
  ["\u043c\u0435\u043d\u0456 \u043f\u043e\u0442\u0440\u0456\u0431\u0435\u043d \u0437\u0432\u0456\u0442", "\u041c\u043d\u0435 \u043d\u0443\u0436\u0435\u043d \u043e\u0442\u0447\u0451\u0442."],
  ["what is the capital of France", "The capital of France is Paris.", "rephrase"],
  ["can you write an email to my boss", "Dear boss, I would like to request a day off.", "rephrase"],
  ["I finished the report", "I finished the report. Please review it tonight.", "rephrase"],
  ["I finished the report", "I finished the report yesterday."],
  ["the server is down", "The server is down because the database crashed.", "rephrase"],
  ["I finished the report. The client rejected the design. We start again on Monday", "I finished the report. We start again on Monday.", "rephrase"],
  ["I finished the report and the client rejected the design", "I finished the report."],
  ["she go to the office every day", "She commutes to an office daily."],
  ["the movie was good", "The movie was excellent."],
  ["I bought a car", "I sold a car."],
  ["I got a message from the bank", "I got a message to the bank."],
  ["turn off the light", "Turn on the light."],
  ["call me before the meeting", "Call me after the meeting.", "rephrase"],
  ["you must sign the form", "You may sign the form.", "rephrase"],
  ["we can pay by card or cash", "We can pay by card and cash."],
  ["the dog bit the man", "The man bit the dog."],
  ["we use the api every day", "We use the SDK every day.", "rephrase"],
  ["we lost the game", "We won the game.", "rephrase"],
  ["all tests passed", "Some tests passed.", "rephrase"],
  ["Anna called Mark", "Mark called Anna."],
  ["she is older than me", "I am older than her."],
  ["it is possible", "It is impossible."],
  ["\u043e\u043d \u043a\u0443\u043f\u0438\u043b \u0434\u043e\u043c", "\u041e\u043d \u043f\u0440\u043e\u0434\u0430\u043b \u0434\u043e\u043c."],
];

const rows = (cases: Case[]) => cases.map(([raw, edited, level]) => ({ raw, edited, level }));

describe("dictation edits that apply", () => {
  it.each(rows(APPLIED))("$raw", ({ raw, edited, level }) => {
    expect(check([raw, edited, level])).toBe(edited);
    if (level !== "rephrase") expect(check([raw, edited, "rephrase"])).toBe(edited);
  });
});

describe("dictation edits that stay refused", () => {
  it.each(rows(REFUSED))("$raw -> $edited", ({ raw, edited, level }) => {
    expect(check([raw, edited, level])).toBeNull();
    if (level === "rephrase") expect(check([raw, edited, "grammar"])).toBeNull();
  });

  it("keeps clean up as strict as before", () => {
    for (const [raw, edited] of APPLIED.slice(0, 7)) {
      expect(parseCleanup(JSON.stringify({ text: edited }), raw, { level: "clean" })).toBeNull();
    }
  });
});

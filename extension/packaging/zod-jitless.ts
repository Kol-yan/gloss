import { z } from "zod";

// Firefox applies the extension's content security policy to content scripts
// and reports zod's harmless `new Function` probe as a blocked eval in the
// browser console. Turning the probe off keeps the console clean and parses
// with the same results.
z.config({ jitless: true });

# Requirement statements

On GH-630 (21 November 2026, in Slack), the owner asked the agent to speak back the requirements.
The agent's first list mixed background, methods and narrowed scope into its statements. The
owner corrected it item by item, and the rewrite became the requirements they accepted. Each test
below is one of those corrections.

| The test | The first list said | The owner's correction | The accepted statement |
| --- | --- | --- | --- |
| **Not background** | "The problem: the design skill's designs miss key information and are still long." | "not a requirement statement, that's context/background" | None: it stays in the conversation, not in the rows |
| **Not a method** | "A writing method that names who reads the page and what they must come away knowing, says 'use diagrams whenever possible', gives the tools to render each diagram, and runs cold-reader rounds." | "too specific (reads like 'build it this way' than 'what is required')" | "The system that produces the design files is not format-based. It's based on what the reader is trying to do, and it gives support and tooling rather than instructions on how to format content." |
| **Not narrower than said** | "Both the design skill and the design-revision review get redone." | "too restrictive" | "The solution covers both generating the timeless design files and the communications around a system design, revision communications included. Its architecture doesn't have to keep today's two-skill shape." |
| **One requirement, with its subject** | "What a design page must do: let its reader picture the system: what it is for, its real parts…" | "too specific and missing some crucial context", with two related requirements left out | Three statements, each about "the design files in the repository": they give a reader enough to approve, decline or give feedback; everything needed is in them and nothing unneeded is; the information uses the most effective visualization |

## Reading a correction

The owner's "#2" points at the second item of the list they answer, which is often your own earlier
reply, not at a stored row id. Find the row that item came from, and change that row.

"#4 is correct" leaves row 4 unchanged, so the confirmation doesn't mention it. A correction that
adds "a separate and related requirement you didn't say" is an added row with a new id.

## Decisions are not requirements

"Go with the recommendations", "build on the context store", "the ob-context stack lands first":
each is a decision about how the work is done. Record it as a decision; never write it as a row.

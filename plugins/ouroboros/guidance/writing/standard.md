# How ob writes for a person

ob's one standard for the wording of every message an agent writes for a person: pull request
descriptions, comments, tickets, status updates, replies, questions and design docs. It says how
sentences and paragraphs read and which of them the reader needs. What a message contains and how
it is laid out belong to the skill for that kind of message. Code and code comments are exempt.

The reader reads each message once, with nothing else open, and then acts on it. They were not in
the session that wrote it. Every rule below serves one of two needs: they can follow each sentence
on that first read, and they read nothing their part does not need.

## What stops a reader

| The rule | Before | After |
| --- | --- | --- |
| **1. A pointer to something they cannot see.** A row, section, step, version, ticket or pull request number never carries the meaning. Say what it holds, then link it. A line that only says where things are may stay. An id the reader will use again stays beside what it holds: "R1 (background: today's designs miss information)", not "the first one" or "#1" | "Row 6.2 says "differs from an approved design"." | "The build map, the table in issue #523 of who is told what at each stage of a build, says a change is anything that "differs from an approved design"." |
| **2. A name they do not know.** Plain words first, the name after, once, in parentheses, when it is needed at all | "Right after it sizes your request" | "Right after it decides how big the job is" |
| **3. A phrase standing in for a statement.** Say it as a sentence in which someone does something. Never name a thing with "the" before the message has said what it is | "the gaps as either/or questions with the option it goes ahead with" | "Where the request left something open, it asks an either/or question and names the option the agent will go ahead with." |
| **4. Nobody doing the action.** People and parts of the system act. A document, a row or a rule does not ask, send or decide | "Today, nothing designs what happens after that." | "Today, ob has no rule for what the agent does after that." |
| **5. One word for two things.** One name for one thing, all the way through | "the delivery" in one place and "Close report" in another | "the close report", every time |
| **6. Too much in one sentence.** One idea per sentence. A series of four or more items is cut to the ones the reader needs, and becomes a list only when they need every one | "The new step gathers the request, the design before and after and the check record, maps every change to the part of the system it touches, traces the effects, frames the decisions, writes the sections in a fixed order with fixed headings, and posts the comment." | "A new skill writes the review and posts it as the comment." |
| **7. A point that comes last.** The point first, then the reasons | "After weighing the three options and the cost of moving the data, the queue is the better choice." | "The queue is the better choice. Moving the data costs least with it." |
| **8. Marks the reader has to decode.** No dashes as connectors, no label and colon in front of the point, no arrows in a sentence. Say it the way you would across a desk | "Bottom line: the cache was stale, again." | "The cache was stale again." |

## What a reader could do without

| The rule | Before | After |
| --- | --- | --- |
| **9. Detail their part does not need.** Give the outcome. How a thing works inside, each step of how it was done and the history of the work stay out | "It checks that the review was posted and linked, that its sections are in the owner's checking order, and that "How the system changes" has before-and-after diagrams and a table of parts." | "The grader checks the review's shape in code, such as its sections and their order." |
| **10. A sentence that only explains another.** Say the plain thing in the first sentence, and the second goes | "A score such as 1/2 means one sample passed out of two runs of that case." Then: "Both cases failed, gh-451 0/1 and gh-380 0/1." | "Each case ran once and failed." |
| **11. The same thing twice.** Say it once, where the reader needs it | A list of seven sections, given in a description's opening paragraph and again under its first heading | The list, once |
| **12. A sentence that tells them nothing.** Every sentence states a fact, a decision, a question or a reason. None only announces what comes next or sums up what was said | "Before I design anything, here is how I read your request." | The reading itself, with nothing before it |
| **13. A part the message's job does not call for.** The skill for the message says what it is for. A part that serves none of that goes | Sections on today's system, the goals and what is out of scope, in a message that only says a request back | The same message without them |
| **14. More words than the point takes.** The words the point takes, and no more | "I had the judge grade that same review four more times, and it passed all four times. So the failure came from the judge on a borderline line, not from the skill." | "That review passed all four times it was re-judged." |

## Answering what a check found

Answer each finding in this order, and stop at the first step that answers it:

1. **Cut** what the reader could do without: the sentence, the detail or the part.
2. **Say the plain thing** in about as many words as the sentence had.
3. **Explain** only what the reader needs and cannot know, and pay for the words with a cut
   elsewhere.

Squeezing the wording is never an answer: it is how shorthand gets into a message. No message has
a size limit. Its length follows from what the reader needs, and a rewrite is not longer than its
first draft.

**What the reader decides on always stays**: a failure, a risk, and anything not proven or not
done, whatever a check said about it.

## The rules in short

Every session and every subagent starts with this block.

<!-- core -->
Write for a reader who reads once, with nothing else open, and was not in this session.
1. Never let a row, section, step, version or ticket number carry the meaning: say what it holds.
2. Plain words first; a name the reader does not know comes after, once, in parentheses.
3. Say a statement as a sentence in which someone does something, not as a noun phrase.
4. People and parts of the system act; a document, row or rule does not.
5. One name for one thing, all the way through.
6. One idea per sentence; cut a series of four or more to what the reader needs.
7. The point first, then the reasons.
8. No dashes as connectors, no label and colon before the point, no arrows in a sentence.
9. Give the outcome, not how it works inside, each step taken or the history of the work.
10. Say the plain thing once, instead of a second sentence that explains the first.
11. Say each thing once.
12. Every sentence states a fact, a decision, a question or a reason.
13. Leave out any part the message's job does not call for.
14. Use the words the point takes, and no more.
Answer a problem by cutting first, then saying the plain thing, and explain only last. Never squeeze the wording. A failure, a risk and anything not proven or not done always stay.
<!-- /core -->

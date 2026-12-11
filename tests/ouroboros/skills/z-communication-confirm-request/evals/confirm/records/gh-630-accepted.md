The owner accepted these requirements at 15:19 PST, after correcting the 14:58 list:

- R1. The design files in the repo, meaning the structured source of truth and the readable files generated from it, give a reader enough to approve, decline, or give feedback on the system design.
- R2. Everything needed for those decisions is in the reviewable files, and nothing unneeded is.
- R3. The information is organized and presented with the most effective visualization: diagrams, bullet points, tables or graphs, whichever fits.
- R4. The system that produces the design files is not format-based. It's based on what the reader is trying to do, and it gives support and tooling rather than instructions on how to format content.
- R5. The source of truth stays structured in the context store, with lineage from requirements (captured at request confirmation) to decisions to design details, whose content can be free-form. It may be simplified if the lineage data stays.
- R6. The readable files that people read, approve and comment on are generated from that structured source.
- R7. The design kept in the repo is timeless and closed. The before and after, open decisions and notes about the change go in the PR and in messages.
- R8. The solution covers both generating the timeless design files and the communications around a system design, revision communications included. Its architecture doesn't have to keep today's two-skill shape.

That today's designs miss key information while still being long is background, not a requirement.

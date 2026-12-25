This pass compares the changes with each other. Other passes read each change closely, so leave out everything that one file alone can show.

Look only for changes in different files that contradict each other:

- One side of a contract changed and the other did not: a name, type, unit, format, status, default, header, queue, key or column.
- Two changes assume different things about the same value, order of steps or state.
- A setting, flag or migration that the new code needs is missing, named differently or has another meaning.
- A caller that was changed for a behaviour that the changed function does not have.

Cite the evidence of both sides. Put the anchor on the side that is wrong. If the contradiction depends on code that is not shown, leave it out.

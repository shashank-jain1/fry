/**
 * Workflows that ship with Fry (docs/phases/phase-3-extensibility.md §8.7). They are kept as
 * YAML text here rather than .yaml files because the build is plain tsc, which copies no
 * assets. Each is parsed with the same parser as user files (source "builtin:<name>").
 */

const PLAN_IMPLEMENT_REVIEW = `name: plan-implement-review
description: Plan a change, implement it, run the tests until they pass, then have it reviewed.
inputs:
  task: { type: string, required: true, description: What to change }
  test: { type: string, default: "npm test", description: The command that runs the tests }
steps:
  - id: plan
    agent: explore
    prompt: |
      Plan how to do this task: {{ inputs.task }}
      Read the relevant code first. List the files to change and the steps, in order.
    output:
      type: object
      properties:
        files: { type: array, items: { type: string } }
        steps: { type: array, items: { type: string } }
      required: [files, steps]

  - id: implement
    agent: general
    prompt: |
      Carry out this task: {{ inputs.task }}
      Follow this plan, adjusting it where the code shows it is wrong: {{ steps.plan.output }}
      When you are done, say briefly what you changed.

  - id: test-loop
    loop:
      max: 3
      until: "{{ steps.test.ok }}"
      steps:
        - id: test
          run: { tool: bash, args: { command: "{{ inputs.test }}", timeout: 600 } }
        - id: fix
          if: "{{ !steps.test.ok }}"
          agent: general
          prompt: |
            The tests fail after this change ({{ inputs.task }}):
            {{ steps.test.output }}
            Fix the code, not the tests.

  - id: review
    gate:
      review:
        agent: explore
        prompt: |
          Review the uncommitted changes (run git diff) made for this task: {{ inputs.task }}
          Look for bugs, missing cases and anything the task asked for that is not done.
          End with exactly one line: VERDICT: approve or VERDICT: reject.
`;

const RESEARCH = `name: research
description: Split a question into sub-questions, research each with its own explore agent, then combine the answers.
inputs:
  question: { type: string, required: true, description: The question to research }
steps:
  - id: split
    agent: explore
    prompt: |
      Break this question into at most 5 sub-questions that can each be answered on its own
      by reading the code and documents in this workspace: {{ inputs.question }}
      Look around briefly first so the sub-questions are concrete.
    output:
      type: object
      properties:
        subquestions: { type: array, items: { type: string }, maxItems: 5 }
      required: [subquestions]

  - id: answers
    foreach: "{{ steps.split.output.subquestions }}"
    as: subquestion
    step:
      id: answer
      agent: explore
      prompt: |
        This is part of a larger question: {{ inputs.question }}
        Answer this part only, citing files and lines: {{ subquestion }}

  - id: synthesis
    agent: explore
    tools: [read, grep, glob]
    prompt: |
      Answer this question: {{ inputs.question }}
      It was split into these sub-questions: {{ steps.split.output.subquestions }}
      Their answers, in the same order: {{ steps.answers.output }}
      Combine them into one answer. Note anything the answers disagree on or leave open.
`;

const BUGFIX = `name: bugfix
description: Reproduce a bug with the tests, then fix it until the tests pass.
inputs:
  bug: { type: string, required: true, description: What is wrong }
  test: { type: string, default: "npm test", description: The command that runs the tests }
steps:
  - id: reproduce
    run: { tool: bash, args: { command: "{{ inputs.test }}", timeout: 600 } }
    continue-on-error: true

  - id: fix-loop
    loop:
      max: 3
      until: "{{ steps.test.ok }}"
      steps:
        - id: fix
          agent: general
          prompt: |
            Fix this bug: {{ inputs.bug }}
            The test command \`{{ inputs.test }}\` currently gives:
            {{ steps.test.output || steps.reproduce.output }}
            If no test covers the bug, add one. Fix the code, not existing tests.
        - id: test
          run: { tool: bash, args: { command: "{{ inputs.test }}", timeout: 600 } }
`;

const COUNCIL = `name: council
description: Ask several models the same question, then combine their answers into one.
inputs:
  question: { type: string, required: true, description: The question to ask }
  models: { type: array, required: true, description: "Model names, e.g. [opus, gemini, gpt]" }
  synthesise: { type: string, default: "role:planner", description: The model that combines the answers }
steps:
  - id: answers
    foreach: "{{ inputs.models }}"
    as: model
    step:
      id: answer
      agent: explore
      model: "{{ model }}"
      prompt: |
        {{ inputs.question }}
        Read the relevant code first where it helps. Answer directly, with your reasons.

  - id: synthesis
    agent: explore
    model: "{{ inputs.synthesise }}"
    prompt: |
      Several models were asked the same question independently. Write the best single answer:
      keep what they agree on, settle their disagreements with reasons (check the code where it
      helps), and say what is still uncertain.

      Question: {{ inputs.question }}
      The models, in order: {{ inputs.models }}
      Their answers, in the same order: {{ steps.answers.output }}
`;

/** YAML built-ins. Manager and goal are written as code: see load.ts BUILTIN_SCRIPTS. */
export const BUILTIN_WORKFLOWS: Record<string, string> = {
  "plan-implement-review": PLAN_IMPLEMENT_REVIEW,
  research: RESEARCH,
  bugfix: BUGFIX,
  council: COUNCIL,
};

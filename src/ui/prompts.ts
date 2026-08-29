import inquirer from "inquirer";

type SeparatorInstance = InstanceType<typeof inquirer.Separator>;

export interface MenuChoice<T extends string> {
  name: string;
  value: T;
  disabled?: string | boolean;
}

/** Thrown when the user aborts an inquirer prompt (Ctrl-C / Esc). The menu
 * loop catches this and bails back to the previous prompt instead of
 * treating undefined as a valid choice. */
export class PromptCancelledError extends Error {
  constructor() {
    super("Prompt cancelled");
    this.name = "PromptCancelledError";
  }
}

function checkAnswer<T>(answer: T | undefined): T {
  if (answer === undefined || answer === null) throw new PromptCancelledError();
  return answer;
}

export async function selectMenu<T extends string>(
  message: string,
  choices: Array<MenuChoice<T> | SeparatorInstance>
): Promise<T> {
  try {
    const { choice } = await inquirer.prompt<{ choice: T }>([
      {
        type: "list",
        name: "choice",
        message,
        choices,
        pageSize: 20,
        loop: false,
      },
    ]);
    return checkAnswer(choice);
  } catch (err) {
    if (err instanceof PromptCancelledError) throw err;
    // inquirer throws a readline-specific error on Ctrl-C — surface it as
    // the same cancellation so the menu loop handles it uniformly.
    throw new PromptCancelledError();
  }
}

export async function confirm(message: string, defaultValue = true): Promise<boolean> {
  try {
    const { value } = await inquirer.prompt<{ value: boolean }>([
      { type: "confirm", name: "value", message, default: defaultValue },
    ]);
    return checkAnswer(value);
  } catch {
    throw new PromptCancelledError();
  }
}

export async function input(message: string, defaultValue?: string): Promise<string> {
  try {
    const { value } = await inquirer.prompt<{ value: string }>([
      { type: "input", name: "value", message, default: defaultValue },
    ]);
    return checkAnswer(value);
  } catch {
    throw new PromptCancelledError();
  }
}

export const Separator = inquirer.Separator;

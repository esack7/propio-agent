/** Structural wire contracts. Kept in parity with providers by the consumer type probe. */
export interface ChatTool {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: {
      type: string;
      properties?: Record<string, unknown>;
      required?: string[];
      [key: string]: unknown;
    };
  };
}

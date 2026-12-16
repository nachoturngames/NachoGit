import { Icon } from "./Icon";

/** Marks an integration that's connected and working. */
export function Connected() {
  return (
    <span className="connected">
      <Icon name="check" size={11} strokeWidth={3} />
      Connected
    </span>
  );
}

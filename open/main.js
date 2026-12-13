// Opens the Flow layout, remembering where it was opened from so that Flow
// can go back there: the layout, and the space, tab and pane that had the keys.
import { View, div } from "gpui-kit";
import { shared, setShared, focused, run, closeOverlay, props, checking } from "herdr";

export default class FlowOpen extends View {
  init() {
    if (checking()) return;
    const now = shared("layout");
    if (now !== "flow") {
      setShared("layout.previous", now);
      setShared("flow.home", focused());
      setShared("flow.fresh", true);
    }
    run("layout.switch", { name: "flow" });
    closeOverlay(props()?.overlay);
  }
  render() {
    return div();
  }
}

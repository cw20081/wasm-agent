// A2UI v0.9 surface state, independent of the transport.
// Each activity snapshot replaces the previous operations for its message ID.
import {MessageProcessor} from '@a2ui/web_core/v0_9';
import {basicCatalog} from '@a2ui/web_core/v0_9/basic_catalog';

const MAX_BYTES = 256 * 1024;
const MAX_OPERATIONS = 512;

export class A2uiActivities {
  constructor(onChange, onAction) {
    this.activities = new Map();
    this.onChange = onChange;
    this.onAction = onAction;
  }
  apply(activityId, operations) {
    if (typeof activityId !== 'string' || !activityId) throw new Error('A2UI activity requires an ID');
    if (!Array.isArray(operations) || operations.length > MAX_OPERATIONS) throw new Error('Invalid A2UI activity operations');
    if (new TextEncoder().encode(JSON.stringify(operations)).length > MAX_BYTES) throw new Error('A2UI activity exceeds size limit');
    // Build a replacement processor before discarding the current surface: an invalid
    // snapshot must never erase a surface that was already successfully displayed.
    const processor = new MessageProcessor([basicCatalog]);
    processor.processMessages(operations);
    const action = processor.model.onAction.subscribe(payload => this.onAction?.(payload));
    const previous = this.activities.get(activityId);
    previous?.action.unsubscribe();
    this.activities.set(activityId, {processor, action});
    this.onChange?.();
    return true;
  }
  clear() {
    for (const {action} of this.activities.values()) action.unsubscribe();
    this.activities.clear();
    this.onChange?.();
  }
  getSurfaces() {
    return Array.from(this.activities.entries()).flatMap(([id, {processor}]) =>
      Array.from(processor.model.surfacesMap.values(), surface => ({activityId:id, surface})));
  }
}

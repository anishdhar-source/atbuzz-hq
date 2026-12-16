/* Number ids (task_history, email_outbox, ...). If the counter is missing it starts after the highest id already there. */
export async function nextId(db, table) {
  const c = db.collection("_counters");
  if (!(await c.findOne({ _id: table }))) {
    const top = await db.collection(table).find({ id: { $type: "number" } }).sort({ id: -1 }).limit(1).next();
    await c.updateOne({ _id: table }, { $setOnInsert: { n: top?.id ?? 0 } }, { upsert: true });
  }
  return (await c.findOneAndUpdate({ _id: table }, { $inc: { n: 1 } }, { returnDocument: "after" })).n;
}

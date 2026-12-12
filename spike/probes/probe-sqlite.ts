import { DatabaseSync } from "node:sqlite"
const db = new DatabaseSync(":memory:")
db.exec("create table if not exists t (x integer)")
db.prepare("insert into t values (?)").run(1)
console.log(db.prepare("select count(*) as n from t").get())

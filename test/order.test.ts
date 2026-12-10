import { describe, expect, test } from "bun:test"
import { orderForRetry, type Ref } from "../pool"

const ref = (id: string): Ref => ({ providerID: "p", id })
const ids = (refs: Ref[]) => refs.map((item) => item.id)

describe("orderForRetry", () => {
  test("skips the failed model when it is in the list", () => {
    const out = orderForRetry([ref("a"), ref("b"), ref("c")], ref("b"))
    expect(ids(out.candidates)).toEqual(["b", "a", "c"])
    expect(out.cursor).toBe(1)
    expect(ids(out.candidates.slice(out.cursor))).toEqual(["a", "c"])
  })

  test("starts at the beginning when the failed model is unknown", () => {
    const out = orderForRetry([ref("a"), ref("b")], ref("x"))
    expect(ids(out.candidates)).toEqual(["a", "b"])
    expect(out.cursor).toBe(0)
  })
})

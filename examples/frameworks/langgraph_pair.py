"""Run a LeanLink callback as a LangGraph node."""


async def run_stage(job):
    from langgraph.graph import END, START, StateGraph
    from typing_extensions import TypedDict

    class State(TypedDict, total=False):
        answer: str

    async def review(state):
        return {"answer": await job()}

    graph = StateGraph(State)
    graph.add_node("review", review)
    graph.add_edge(START, "review")
    graph.add_edge("review", END)
    result = await graph.compile().ainvoke({})
    return result["answer"]


if __name__ == "__main__":
    from pair_demo import demo
    demo(run_stage, "langgraph")

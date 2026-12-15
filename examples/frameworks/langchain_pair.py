"""Use a LeanLink callback inside a LangChain runnable."""


async def run_stage(job):
    from langchain_core.runnables import RunnableLambda

    async def review(_):
        return await job()

    return await RunnableLambda(review).ainvoke(None)


if __name__ == "__main__":
    from pair_demo import demo
    demo(run_stage, "langchain-core")

"""Run a LeanLink callback as a CrewAI Flow step."""


async def run_stage(job):
    from crewai.flow.flow import Flow, start

    class ReviewFlow(Flow):
        # This step only calls our supplied callback. It needs no memory model.
        _skip_auto_memory = True

        @start()
        async def review(self):
            return await job()

    flow = ReviewFlow(tracing=False, suppress_flow_events=True, persistence=None)
    return await flow.kickoff_async()


if __name__ == "__main__":
    from pair_demo import demo
    demo(run_stage, "crewai")

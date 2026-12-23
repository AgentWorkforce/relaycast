import asyncio,signal,statistics,json,time
totals=[0,0.0,0,0.0]
async def link(src,dst):
 try:
  while data:=await src.read(65536):
   t=time.monotonic()
   await asyncio.sleep(.001)
   ms=(time.monotonic()-t)*1000
   totals[0]+=1;totals[1]+=ms;totals[2]+=int(ms>2);totals[3]=max(totals[3],ms)
   dst.write(data)
   await dst.drain()
 except (ConnectionError,asyncio.CancelledError):pass
 finally:dst.close()
async def connect(r,w):
 try:
  pg,pgw = await asyncio.open_connection('127.0.0.1',57863)
  await asyncio.gather(link(r,pgw),link(pg,w))
 finally:w.close()
async def main():
 stop=asyncio.Event()
 asyncio.get_running_loop().add_signal_handler(signal.SIGTERM,stop.set)
 async with await asyncio.start_server(connect,'127.0.0.1',57864) as server:
  print('proxy ready',flush=True)
  await stop.wait()
 if totals[0]:
  with open('delay.json','w') as f:json.dump(dict(chunks=totals[0],avg_ms=totals[1]/totals[0],above_2ms=totals[2],max_ms=totals[3]),f)
asyncio.run(main())

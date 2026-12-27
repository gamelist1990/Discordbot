/** One initial Discord reply; never send a second after an uncertain POST. */
export class ResidentReplyStream {
    private attempted=false;
    private message?:{edit:(text:string)=>Promise<unknown>};
    private tail=Promise.resolve();
    private timer?:ReturnType<typeof setTimeout>;
    private latest='';
    private last='';
    private lastAt=0;
    private closed=false;
    private running=false;

    constructor(private readonly post:(text:string)=>Promise<{edit:(text:string)=>Promise<unknown>}>,
        private readonly allowed:()=>boolean,
        private readonly intervalMs=300){}

    update(visible:string):void {
        if(this.closed||!visible.trim())return;
        this.latest=visible.slice(0,1750)+' ▍';
        this.pump();
    }
    private async write(text:string):Promise<boolean>{
        if(text===this.last)return true;
        if(!this.allowed())return false;
        try{
            if(this.message)await this.message.edit(text);
            else{
                if(this.attempted)return false;
                this.attempted=true;
                this.message=await this.post(text);
            }
            this.last=text;
            return true;
        }catch{return false;}
    }
    private pump():void {
        if(this.closed||this.running||this.timer||!this.latest||this.latest===this.last)return;
        if(this.attempted&&!this.message)return;
        const delay=this.lastAt+this.intervalMs-Date.now();
        if(delay>0){
            this.timer=setTimeout(()=>{this.timer=undefined;this.pump();},delay);
            return;
        }
        const text=this.latest;
        this.running=true;
        this.lastAt=Date.now();
        this.tail=this.write(text).then(ok=>{
            this.running=false;
            if(ok)this.pump();
        });
    }
    async finish(text:string):Promise<boolean>{
        if(this.closed)return false;
        this.cancel();
        await this.tail;
        // Always replace the partial text with the clean final, including after
        // a failed intermediate edit; a failed POST is never attempted twice.
        return this.write(text.slice(0,1750));
    }
    cancel():void {
        this.closed=true;
        if(this.timer)clearTimeout(this.timer);
        this.timer=undefined;
    }
}

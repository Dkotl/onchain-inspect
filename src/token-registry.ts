export interface NewToken{
    mint:string;
    name:string;
    symbol:string;
    uri:string;
    creator:string;
    signature:string;
    createdAt:number;
}
class TokenRegistry{
    private tokens = new Map<string , NewToken>()
    add(token:NewToken):boolean{
        if(this.tokens.has(token.mint)){
            return false
        }
        this.tokens.set(token.mint,token)
        return true
    }
    getAll():NewToken[]{
        return [...this.tokens.values()]
    }
     print(token: NewToken): void {
    console.log("\n================================");
    console.log("NEW PUMP.FUN TOKEN");
    console.log("================================");
    console.log("Name:", token.name);
    console.log("Symbol:", token.symbol);
    console.log("Mint:", token.mint);
    console.log("Creator:", token.creator);
    console.log("Created:", new Date(token.createdAt).toISOString());
    console.log("Transaction:", token.signature);
    console.log(
      "Explorer:",
      `https://solscan.io/token/${token.mint}`
    );
    console.log("================================\n");
  }
}
export const tokenRegistry = new TokenRegistry()

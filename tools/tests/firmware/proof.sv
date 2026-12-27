module proof(input clk, rst_n, valid, input [15:0] word_in,output mismatch);
wire signed [15:0] sample;
reg signed [15:0] expected;
wire signed [15:0] decoded = $signed(word_in) >>> 4;
temp_rx dut(.clk(clk),.rst_n(rst_n),.valid(valid),.word_in(word_in),.sample(sample));
always @(posedge clk)
  expected <= !rst_n ? 16'b0 : valid ? decoded : sample;
assign mismatch = expected != sample;
endmodule
